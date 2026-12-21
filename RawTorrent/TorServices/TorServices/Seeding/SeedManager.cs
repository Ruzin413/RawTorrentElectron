using System.Collections.Concurrent;
using System.Diagnostics;
using System.Net;
using System.Net.Sockets;
using System.Text;
using TorServices.Core;
using TorServices.Data;
using TorServices.Models;
using TorServices.Network;

namespace TorServices.Seeding;

public record SeedingStatus(bool Enabled, int Torrents, int Peers, long UploadBytesPerSecond, long UploadedBytes);
public record SeedingHistoryPeer(string Address, string Client, string Torrent, long Bytes, int PieceCount, byte[] Pieces, DateTime FirstSeen, DateTime LastSeen, bool Connected);
public record SeedingHistory(List<SeedingHistoryPeer> Peers, List<SeedSample> Samples, List<SeedPiece> RecentPieces);

/// <summary>
/// Shares completed torrents with other peers while the user has seeding switched on (off by default).
/// Peers reach us through the shared listening port, and we also connect to the peers trackers know
/// about, since many home connections can't be reached from outside.
/// </summary>
public sealed class SeedManager
{
    private const int MaxConnections = 60;
    private const int MaxOutgoingPerAnnounce = 20;
    private const int MaxHistoryRows = 200; // per request; more is kept on disk
    private const int UploadSlots = 8;
    private static readonly TimeSpan AnnounceInterval = TimeSpan.FromMinutes(30);
    private static readonly TimeSpan SlotTime = TimeSpan.FromSeconds(30);

    private readonly CsvDataStore _store;
    private readonly string _metadataDir;
    private readonly SeedHistory _history;
    private readonly TrackerClient _tracker = new();
    private readonly string _peerId = "-TS0001-" + Guid.NewGuid().ToString("N")[..12];
    private readonly ConcurrentDictionary<string, SeedTorrent> _torrents = new(); // by torrent id
    private readonly ConcurrentDictionary<SeedConnection, SeedTorrent> _connections = new();
    private readonly ConcurrentDictionary<string, bool> _unusable = new(); // files missing or changed; retried when switched on again
    private readonly object _lock = new();
    private CancellationTokenSource? _cts;

    public SeedManager(CsvDataStore store, string metadataDir, SeedHistory history)
    {
        _store = store;
        _metadataDir = metadataDir;
        _history = history;
    }

    public bool Enabled => _cts != null;

    public SeedingStatus GetStatus() => new(
        Enabled,
        _torrents.Count,
        _connections.Count,
        (long)_torrents.Values.Sum(t => t.UploadRate),
        _torrents.Values.Sum(t => t.Uploaded));

    public SeedingHistory GetHistory()
    {
        var connected = _connections.Select(c => (c.Key.RemoteAddress, c.Value.Id)).ToHashSet();
        var (peers, samples, log) = _history.Snapshot();
        return new SeedingHistory(
            peers.Select(p => new SeedingHistoryPeer(p.Address, p.Client, p.Torrent, p.Bytes, p.PieceCount, p.Pieces, p.FirstSeen, p.LastSeen,
                connected.Contains((p.Address, p.TorrentId)))).ToList(),
            samples,
            log.AsEnumerable().Reverse().Take(MaxHistoryRows).ToList());
    }

    public void ClearHistory() => _history.Clear();

    public bool IsSeeding(string id, out long rate, out long uploaded, out int peers)
    {
        rate = uploaded = peers = 0;
        if (!Enabled || !_torrents.TryGetValue(id, out var torrent)) return false;
        rate = (long)torrent.UploadRate;
        uploaded = torrent.Uploaded;
        peers = _connections.Values.Count(t => t == torrent);
        return true;
    }

    public void SetEnabled(bool enabled)
    {
        lock (_lock)
        {
            if (enabled == Enabled) return;
            if (enabled)
            {
                _unusable.Clear();
                _cts = new CancellationTokenSource();
                var token = _cts.Token;
                Task.Run(() => RunAsync(token)).FireAndForget("Seeding");
                return;
            }
            _cts!.Cancel();
            _cts = null;
        }
        foreach (var id in _torrents.Keys) Remove(id);
        _history.Save();
    }

    /// <summary>Stops sharing a torrent and closes its connections, e.g. before its files are deleted.</summary>
    public void Remove(string id)
    {
        if (!_torrents.TryRemove(id, out var torrent)) return;
        foreach (var (connection, owner) in _connections)
        {
            if (owner == torrent) connection.Dispose();
        }
        AnnounceAsync(torrent, stopping: true).FireAndForget("Seeding stop announce");
    }

    /// <summary>
    /// Serves an incoming peer whose handshake has been read already. Returns false when the torrent
    /// isn't being seeded, in which case the connection is left untouched.
    /// </summary>
    public async Task<bool> TryServeIncomingAsync(byte[] handshake, TcpClient client)
    {
        var token = _cts?.Token;
        var torrent = _torrents.Values.FirstOrDefault(t => handshake.AsSpan(28, 20).SequenceEqual(t.InfoHash));
        if (token == null || torrent == null) return false;
        await ServeAsync(torrent, client, handshake, token.Value);
        return true;
    }

    private async Task RunAsync(CancellationToken token)
    {
        long last = Stopwatch.GetTimestamp();
        try
        {
            for (int second = 0; ; second++)
            {
                if (second % 5 == 0)
                {
                    AddCompletedTorrents(token);
                    AssignUploadSlots();
                }

                _history.RecordConnected(_connections.Count);
                if (second % 15 == 14) _history.Save();

                double elapsed = Stopwatch.GetElapsedTime(last).TotalSeconds;
                last = Stopwatch.GetTimestamp();
                foreach (var torrent in _torrents.Values)
                {
                    torrent.UpdateRate(elapsed);
                    if (torrent.Broken)
                    {
                        AppLogger.Log("SEEDING", $"The files of '{torrent.Name}' changed or can't be read; not sharing it");
                        _unusable[torrent.Id] = true;
                        Remove(torrent.Id);
                    }
                    else if (DateTime.UtcNow >= torrent.NextAnnounce)
                    {
                        torrent.NextAnnounce = DateTime.UtcNow + AnnounceInterval;
                        FindPeersAsync(torrent, token).FireAndForget("Seeding announce");
                    }
                }
                await Task.Delay(1000, token);
            }
        }
        catch (OperationCanceledException) { }
    }

    private void AddCompletedTorrents(CancellationToken token)
    {
        var completed = _store.GetAllProgress().Where(p => p.Status == "Completed").Select(p => p.TorrentId).ToHashSet();
        foreach (var id in _torrents.Keys.Where(id => !completed.Contains(id))) Remove(id);
        foreach (var record in _store.GetAllTorrents())
        {
            if (!completed.Contains(record.Id) || _torrents.ContainsKey(record.Id) || _unusable.ContainsKey(record.Id)) continue;

            SeedTorrent? torrent = null;
            try { torrent = SeedTorrent.Load(record, FindTorrentFile(record)); }
            catch (Exception ex) { AppLogger.LogError("SEEDING", ex, $"Can't share '{record.Name}'"); }

            lock (_lock)
            {
                if (token.IsCancellationRequested) return;
                if (torrent != null) _torrents[record.Id] = torrent;
                else _unusable[record.Id] = true;
            }
        }
    }

    private string? FindTorrentFile(TorrentRecord record)
    {
        var cached = Path.Combine(_metadataDir, record.Id.ToLowerInvariant() + ".torrent");
        return File.Exists(cached) ? cached : File.Exists(record.TorrentPath) ? record.TorrentPath : null;
    }

    private async Task FindPeersAsync(SeedTorrent torrent, CancellationToken token)
    {
        var peers = await AnnounceAsync(torrent, stopping: false);
        if (token.IsCancellationRequested) return;
        await Task.WhenAll(peers.Distinct().OrderBy(_ => Random.Shared.Next()).Take(MaxOutgoingPerAnnounce)
            .Select(address => ConnectAsync(torrent, address, token)));
    }

    private async Task<IEnumerable<string>> AnnounceAsync(SeedTorrent torrent, bool stopping)
    {
        var results = await Task.WhenAll(torrent.Trackers.Select(url =>
            _tracker.GetPeers(url, torrent.InfoHash, 0, _peerId, torrent.Uploaded, stopping)));
        return results.SelectMany(peers => peers);
    }

    private async Task ConnectAsync(SeedTorrent torrent, string address, CancellationToken token)
    {
        if (!IPEndPoint.TryParse(address, out var endPoint) || endPoint.Port == 0) return;
        var client = new TcpClient();
        try
        {
            using var timeout = CancellationTokenSource.CreateLinkedTokenSource(token);
            timeout.CancelAfter(TimeSpan.FromSeconds(8));
            await client.ConnectAsync(endPoint, timeout.Token);
        }
        catch (Exception ex) when (ex is SocketException or OperationCanceledException)
        {
            client.Dispose();
            return;
        }
        await ServeAsync(torrent, client, null, token);
    }

    private async Task ServeAsync(SeedTorrent torrent, TcpClient client, byte[]? handshake, CancellationToken token)
    {
        try
        {
            using var connection = new SeedConnection(client, torrent, Encoding.ASCII.GetBytes(_peerId));
            connection.InterestChanged = AssignUploadSlots;
            connection.PieceSent = piece =>
                _history.RecordPiece(connection.RemoteAddress, torrent.Id, piece, torrent.PieceCount);
            connection.BlockSent = bytes =>
            {
                torrent.CountUpload(bytes);
                _history.RecordUpload(connection.RemoteAddress, connection.ClientName, torrent.Id, torrent.Name, bytes);
            };
            if (_connections.Count >= MaxConnections) return;
            _connections[connection] = torrent;
            try
            {
                // Seeding may have been switched off, or the torrent removed, just before it was registered
                if (token.IsCancellationRequested || !_torrents.ContainsKey(torrent.Id)) return;
                await connection.RunAsync(handshake, token);
            }
            finally
            {
                _connections.TryRemove(connection, out _);
                AssignUploadSlots();
            }
        }
        catch (Exception ex) when (ex is IOException or SocketException or OperationCanceledException
            or ObjectDisposedException or InvalidDataException or InvalidOperationException)
        {
            // Peers come and go
        }
        finally { client.Dispose(); }
    }

    /// <summary>Gives the upload slots to interested peers, taking turns when there are more peers than slots.</summary>
    private void AssignUploadSlots()
    {
        var changed = new List<SeedConnection>();
        lock (_lock)
        {
            var now = DateTime.UtcNow;
            var interested = _connections.Keys.Where(c => c.Interested).OrderBy(c => c.SlotChanged).ToList();
            var waiting = interested.Where(c => !c.HasSlot).ToList();
            var holding = interested.Where(c => c.HasSlot).ToList();

            int free = UploadSlots - holding.Count;
            foreach (var connection in holding)
            {
                if (free >= waiting.Count || now - connection.SlotChanged < SlotTime) break;
                connection.HasSlot = false;
                changed.Add(connection);
                free++;
            }
            foreach (var connection in waiting.Take(Math.Max(0, free)))
            {
                connection.HasSlot = true;
                changed.Add(connection);
            }
            foreach (var connection in changed) connection.SlotChanged = now;
        }
        // Not awaited: a peer that stopped reading must not hold up the others
        foreach (var connection in changed) connection.SendSlotStateAsync().FireAndForget("Seeding slot");
    }
}
