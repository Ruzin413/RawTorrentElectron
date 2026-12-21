using System.Buffers.Binary;
using System.Collections.Concurrent;
using System.Net;
using System.Net.Sockets;
using System.Text;
using System.Threading.Channels;
using TorServices.Network;
using TorServices.Parser;

namespace TorServices.Seeding;

/// <summary>One peer downloading from us. Everything it sends is untrusted, so sizes and ranges are checked.</summary>
internal sealed class SeedConnection : IDisposable
{
    private const byte Cancel = 8;
    private const byte MetadataExtension = 1; // the id we ask peers to use for ut_metadata
    private const int MaxBlock = 128 * 1024;
    private const int MaxQueuedRequests = 500;
    private const int MetadataBlock = 16 * 1024;
    private static readonly TimeSpan IdleTimeout = TimeSpan.FromMinutes(3);
    private static readonly TimeSpan SendTimeout = TimeSpan.FromSeconds(60);
    private static readonly TimeSpan KeepAliveInterval = TimeSpan.FromSeconds(90);

    private readonly TcpClient _client;
    private readonly NetworkStream _stream;
    private readonly SeedTorrent _torrent;
    private readonly byte[] _peerId;
    private readonly SemaphoreSlim _sending = new(1, 1);
    // Requests in order of arrival; _wanted tells which of them are still current
    private readonly Channel<(int index, int begin, int length)> _requests =
        Channel.CreateBounded<(int, int, int)>(MaxQueuedRequests * 4);
    private readonly ConcurrentDictionary<(int index, int begin, int length), bool> _wanted = new();
    private readonly Dictionary<int, int> _partlySent = new(); // piece -> bytes, only used by the upload loop
    private int _remoteMetadataId;

    public bool Interested { get; private set; }
    public Action? InterestChanged { get; set; }
    public Action<int>? BlockSent { get; set; }
    public Action<int>? PieceSent { get; set; }
    public string RemoteAddress { get; }
    public string ClientName { get; private set; } = "Unknown";

    // Managed by SeedManager
    public volatile bool HasSlot;
    public DateTime SlotChanged = DateTime.MinValue;

    public SeedConnection(TcpClient client, SeedTorrent torrent, byte[] peerId)
    {
        _client = client;
        _client.NoDelay = true;
        _stream = client.GetStream();
        _torrent = torrent;
        _peerId = peerId;
        var address = (client.Client.RemoteEndPoint as IPEndPoint)?.Address;
        RemoteAddress = (address is { IsIPv4MappedToIPv6: true } ? address.MapToIPv4() : address)?.ToString() ?? "unknown";
    }

    // Most clients name themselves in the peer id, e.g. "-qB4650-..."
    private static string ReadClientName(ReadOnlySpan<byte> peerId)
    {
        if (peerId[0] != '-' || peerId[7] != '-') return "Unknown";
        return Encoding.ASCII.GetString(peerId.Slice(1, 2)) switch
        {
            "qB" => "qBittorrent",
            "TR" => "Transmission",
            "UT" or "UM" or "UW" => "µTorrent",
            "BT" => "BitTorrent",
            "DE" => "Deluge",
            "LT" or "lt" => "libtorrent",
            "AZ" => "Vuze",
            "BI" => "BiglyBT",
            "BC" => "BitComet",
            "KT" => "KTorrent",
            "TX" => "Tixati",
            "WW" => "WebTorrent",
            "TS" => "RawTorrent",
            _ => "Unknown"
        };
    }

    /// <param name="handshake">The peer's handshake if it connected to us; null if we connected to it.</param>
    /// <param name="stopToken">Cancelled when seeding is switched off.</param>
    public async Task RunAsync(byte[]? handshake, CancellationToken stopToken)
    {
        using var cts = CancellationTokenSource.CreateLinkedTokenSource(stopToken);
        var token = cts.Token;

        var ours = new byte[68];
        ours[0] = 19;
        Encoding.ASCII.GetBytes("BitTorrent protocol").CopyTo(ours, 1);
        ours[25] |= 0x10; // extension protocol
        _torrent.InfoHash.CopyTo(ours, 28);
        _peerId.CopyTo(ours, 48);
        await _stream.WriteAsync(ours, token);

        if (handshake == null)
        {
            handshake = new byte[68];
            await ReadAsync(handshake, TimeSpan.FromSeconds(10), token);
            if (handshake[0] != 19 || !handshake.AsSpan(28, 20).SequenceEqual(_torrent.InfoHash)) return;
        }
        if (handshake.AsSpan(48, 20).SequenceEqual(_peerId)) return; // that's us
        ClientName = ReadClientName(handshake.AsSpan(48, 20));

        var bitfield = new byte[(_torrent.PieceCount + 7) / 8];
        for (int i = 0; i < _torrent.PieceCount; i++) bitfield[i / 8] |= (byte)(0x80 >> (i % 8));
        await SendAsync(PeerMessage.Bitfield, bitfield, token);

        if ((handshake[25] & 0x10) != 0 && _torrent.InfoBytes != null)
        {
            await SendExtendedAsync(0, BencodeEncoder.EncodeDictionary(new Dictionary<string, object>
            {
                ["m"] = new Dictionary<string, object> { ["ut_metadata"] = (int)MetadataExtension },
                ["metadata_size"] = _torrent.InfoBytes.Length
            }), token);
        }

        // Whichever ends first ends the connection
        var tasks = new[] { ReceiveLoopAsync(token), UploadLoopAsync(token), KeepAliveLoopAsync(token) };
        await Task.WhenAny(tasks);
        cts.Cancel();
        Dispose();
        await Task.WhenAll(tasks);
    }

    private async Task ReceiveLoopAsync(CancellationToken token)
    {
        // Nothing a downloader sends is large, apart from the bitfield of a huge torrent
        int maxLength = Math.Max(64 * 1024, _torrent.PieceCount / 8 + 16);
        var header = new byte[4];
        while (true)
        {
            await ReadAsync(header, IdleTimeout, token);
            int length = BinaryPrimitives.ReadInt32BigEndian(header);
            if (length == 0) continue; // keep-alive
            if (length < 0 || length > maxLength) throw new InvalidDataException("Oversized message");
            var body = new byte[length];
            await ReadAsync(body, IdleTimeout, token);
            var payload = body.AsMemory(1);

            switch (body[0])
            {
                case PeerMessage.Interested:
                case PeerMessage.NotInterested:
                    Interested = body[0] == PeerMessage.Interested;
                    if (!Interested) HasSlot = false;
                    InterestChanged?.Invoke();
                    break;

                case PeerMessage.Bitfield:
                    if (IsComplete(payload.Span)) return; // another seed: nothing to give each other
                    break;

                case PeerMessage.Request when payload.Length == 12:
                    var request = ReadRequest(payload.Span);
                    if (!HasSlot || !IsValid(request) || _wanted.Count >= MaxQueuedRequests || !_wanted.TryAdd(request, true)) break;
                    if (!_requests.Writer.TryWrite(request)) throw new InvalidDataException("Request flood");
                    break;

                case Cancel when payload.Length == 12:
                    _wanted.TryRemove(ReadRequest(payload.Span), out _);
                    break;

                case PeerMessage.Extended when payload.Length > 1:
                    await HandleExtendedAsync(payload.Span[0], payload[1..].ToArray(), token);
                    break;
            }
        }
    }

    private async Task UploadLoopAsync(CancellationToken token)
    {
        await foreach (var request in _requests.Reader.ReadAllAsync(token))
        {
            if (!_wanted.ContainsKey(request)) continue; // cancelled meanwhile
            await BufferbloatControl.Upload.WaitAsync(request.length, token);
            var data = await _torrent.ReadBlockAsync(request.index, request.begin, request.length, token);
            if (data == null) return;
            if (!_wanted.TryRemove(request, out _)) continue;

            var payload = new byte[8 + data.Length];
            BinaryPrimitives.WriteInt32BigEndian(payload, request.index);
            BinaryPrimitives.WriteInt32BigEndian(payload.AsSpan(4), request.begin);
            data.CopyTo(payload, 8);
            await SendAsync(PeerMessage.Piece, payload, token);
            BlockSent?.Invoke(data.Length);

            int sent = _partlySent.GetValueOrDefault(request.index) + data.Length;
            if (sent < _torrent.PieceLength(request.index)) _partlySent[request.index] = sent;
            else
            {
                _partlySent.Remove(request.index);
                PieceSent?.Invoke(request.index);
            }
            BufferbloatControl.Upload.OnTransferred(data.Length);
        }
    }

    private async Task KeepAliveLoopAsync(CancellationToken token)
    {
        while (true)
        {
            await Task.Delay(KeepAliveInterval, token);
            await SendRawAsync(new byte[4], token);
        }
    }

    /// <summary>Tells the peer whether it may request data now.</summary>
    public async Task SendSlotStateAsync()
    {
        bool open = HasSlot;
        if (!open) _wanted.Clear();
        try { await SendAsync(open ? PeerMessage.Unchoke : PeerMessage.Choke, Array.Empty<byte>(), CancellationToken.None); }
        catch (Exception ex) when (ex is IOException or ObjectDisposedException or OperationCanceledException) { }
    }

    // Hands the torrent's metadata to peers that only have a magnet link (BEP 9)
    private async Task HandleExtendedAsync(byte id, byte[] payload, CancellationToken token)
    {
        Dictionary<string, object>? message;
        try { message = new BencodeParser(payload).Parse() as Dictionary<string, object>; }
        catch (Exception ex) { throw new InvalidDataException("Malformed extension message", ex); }
        if (message == null) return;

        if (id == 0)
        {
            if (message.GetValueOrDefault("m") is Dictionary<string, object> offered)
                _remoteMetadataId = AsInt(offered.GetValueOrDefault("ut_metadata")) is int remote and > 0 and < 256 ? remote : 0;
            return;
        }

        var info = _torrent.InfoBytes;
        if (id != MetadataExtension || info == null || _remoteMetadataId == 0) return;
        if (AsInt(message.GetValueOrDefault("msg_type")) != 0) return; // only requests
        if (AsInt(message.GetValueOrDefault("piece")) is not int piece || piece < 0 || piece > (info.Length - 1) / MetadataBlock) return;

        var head = BencodeEncoder.EncodeDictionary(new Dictionary<string, object>
        {
            ["msg_type"] = 1, ["piece"] = piece, ["total_size"] = info.Length
        });
        int start = piece * MetadataBlock;
        var reply = head.Concat(info.Skip(start).Take(MetadataBlock)).ToArray();
        await SendExtendedAsync((byte)_remoteMetadataId, reply, token);
    }

    private static int? AsInt(object? value) => value switch
    {
        int i => i,
        long l and >= int.MinValue and <= int.MaxValue => (int)l,
        _ => null
    };

    private static (int index, int begin, int length) ReadRequest(ReadOnlySpan<byte> p) => (
        BinaryPrimitives.ReadInt32BigEndian(p),
        BinaryPrimitives.ReadInt32BigEndian(p[4..]),
        BinaryPrimitives.ReadInt32BigEndian(p[8..]));

    private bool IsValid((int index, int begin, int length) r) =>
        r.index >= 0 && r.index < _torrent.PieceCount && r.begin >= 0 && r.length is > 0 and <= MaxBlock
        && (long)r.begin + r.length <= _torrent.PieceLength(r.index);

    private bool IsComplete(ReadOnlySpan<byte> bitfield)
    {
        if (bitfield.Length < (_torrent.PieceCount + 7) / 8) return false;
        for (int i = 0; i < _torrent.PieceCount; i++)
            if ((bitfield[i / 8] & (0x80 >> (i % 8))) == 0) return false;
        return true;
    }

    private Task SendExtendedAsync(byte id, byte[] payload, CancellationToken token) =>
        SendAsync(PeerMessage.Extended, payload.Prepend(id).ToArray(), token);

    private Task SendAsync(byte id, byte[] payload, CancellationToken token)
    {
        var message = new byte[5 + payload.Length];
        BinaryPrimitives.WriteInt32BigEndian(message, 1 + payload.Length);
        message[4] = id;
        payload.CopyTo(message, 5);
        return SendRawAsync(message, token);
    }

    private async Task SendRawAsync(byte[] message, CancellationToken token)
    {
        using var timeout = CancellationTokenSource.CreateLinkedTokenSource(token);
        timeout.CancelAfter(SendTimeout);
        await _sending.WaitAsync(timeout.Token);
        try { await _stream.WriteAsync(message, timeout.Token); }
        finally { _sending.Release(); }
    }

    private async Task ReadAsync(byte[] buffer, TimeSpan limit, CancellationToken token)
    {
        using var timeout = CancellationTokenSource.CreateLinkedTokenSource(token);
        timeout.CancelAfter(limit);
        await _stream.ReadExactlyAsync(buffer, timeout.Token);
    }

    public void Dispose() => _client.Dispose();
}
