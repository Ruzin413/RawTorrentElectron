using System.Security.Cryptography;
using System.Text;
using TorServices.Core;
using TorServices.Models;
using TorServices.Parser;

namespace TorServices.Seeding;

/// <summary>A completed torrent on disk, read-only. Files are opened per read, so they can still be moved or deleted.</summary>
internal sealed class SeedTorrent
{
    // For torrents without a working tracker of their own; downloads use these as well
    private static readonly string[] PublicTrackers =
    {
        "udp://tracker.opentrackr.org:1337/announce",
        "udp://exodus.desync.com:6969/announce"
    };

    private readonly TorrentMetadata _metadata;
    private readonly string _root;
    private readonly bool[] _verified;
    private readonly SemaphoreSlim _verifying = new(1, 1);
    private long _uploaded;
    private long _countedUpload;

    public string Id { get; }
    public string Name => _metadata.Name;
    public byte[] InfoHash { get; }
    /// <summary>The info dictionary for peers with only a magnet link, or null if we don't have its exact original bytes.</summary>
    public byte[]? InfoBytes { get; }
    public IReadOnlyList<string> Trackers { get; }
    public int PieceCount { get; }
    public DateTime NextAnnounce { get; set; } = DateTime.MinValue;
    public long Uploaded => Interlocked.Read(ref _uploaded);
    public double UploadRate { get; private set; }
    public bool Broken { get; private set; }

    private SeedTorrent(string id, byte[] infoHash, byte[]? infoBytes, TorrentMetadata metadata, string root, IReadOnlyList<string> trackers)
    {
        Id = id;
        InfoHash = infoHash;
        InfoBytes = infoBytes;
        _metadata = metadata;
        _root = root;
        Trackers = trackers;
        PieceCount = metadata.Pieces.Length / 20;
        _verified = new bool[PieceCount];
    }

    /// <summary>Returns null when the torrent file or any downloaded file is missing or has a different size.</summary>
    public static SeedTorrent? Load(TorrentRecord record, string? torrentFile)
    {
        if (torrentFile == null) return null;
        var parser = new BencodeParser(File.ReadAllBytes(torrentFile));
        if (parser.Parse() is not Dictionary<string, object> meta || meta["info"] is not Dictionary<string, object> info) return null;

        var hash = TorrentCrypto.ComputeInfoHash(parser.RawInfoBytes);
        byte[]? infoBytes = parser.RawInfoBytes;
        // Magnet torrents use their info hash as id; their cached metadata was re-encoded and may differ
        if (record.Id.Length == 40)
        {
            var expected = Convert.FromHexString(record.Id);
            if (!expected.AsSpan().SequenceEqual(hash)) infoBytes = null;
            hash = expected;
        }

        var metadata = new TorrentMetadata(info);
        if (metadata.Pieces.Length == 0 || metadata.PieceLength <= 0) return null;
        if (metadata.Name != record.Name) metadata.Rename(record.Name); // "name (1)" when the original name was taken

        var root = AppPaths.ResolveOutputDir(record.OutputDir);
        foreach (var expected in metadata.Files)
        {
            var file = new FileInfo(Path.Combine(root, expected.Path));
            if (!file.Exists || file.Length != expected.Length) return null;
        }

        var trackers = new List<string>();
        void Add(object? url) { if (url is byte[] bytes) trackers.Add(Encoding.UTF8.GetString(bytes)); }
        Add(meta.GetValueOrDefault("announce"));
        if (meta.GetValueOrDefault("announce-list") is List<object> tiers)
            foreach (var tier in tiers.OfType<List<object>>()) tier.ForEach(Add);
        if (!string.IsNullOrEmpty(record.MagnetUri)) trackers.AddRange(MagnetParser.Parse(record.MagnetUri).Trackers);
        // Private torrents must only ever be announced to their own trackers
        bool isPrivate = info.TryGetValue("private", out var flag) && IntHelper.ToInt(flag) == 1;
        if (!isPrivate) trackers.AddRange(PublicTrackers);

        return new SeedTorrent(record.Id, hash, infoBytes, metadata, root, trackers.Distinct().ToList());
    }

    public int PieceLength(int index) =>
        (int)Math.Min(_metadata.PieceLength, _metadata.TotalLength - (long)index * _metadata.PieceLength);

    /// <summary>Reads part of a piece, or returns null if the files no longer hold the original data.</summary>
    public async Task<byte[]?> ReadBlockAsync(int index, int begin, int length, CancellationToken token)
    {
        if (Broken) return null;
        long pieceStart = (long)index * _metadata.PieceLength;
        try
        {
            if (!_verified[index])
            {
                await _verifying.WaitAsync(token); // one whole piece in memory at a time
                try
                {
                    if (!_verified[index])
                    {
                        var piece = await ReadAsync(pieceStart, PieceLength(index), token);
                        if (!SHA1.HashData(piece).AsSpan().SequenceEqual(_metadata.Pieces.AsSpan(index * 20, 20)))
                        {
                            Broken = true;
                            return null;
                        }
                        _verified[index] = true;
                    }
                }
                finally { _verifying.Release(); }
            }
            return await ReadAsync(pieceStart + begin, length, token);
        }
        catch (Exception ex) when (ex is IOException or UnauthorizedAccessException)
        {
            Broken = true;
            return null;
        }
    }

    private async Task<byte[]> ReadAsync(long offset, int length, CancellationToken token)
    {
        var data = new byte[length];
        foreach (var file in _metadata.Files)
        {
            long from = Math.Max(offset, file.Offset);
            long to = Math.Min(offset + length, file.Offset + file.Length);
            if (from >= to) continue;

            using var handle = File.OpenHandle(Path.Combine(_root, file.Path), FileMode.Open, FileAccess.Read,
                FileShare.ReadWrite | FileShare.Delete, FileOptions.Asynchronous);
            var target = data.AsMemory((int)(from - offset), (int)(to - from));
            long position = from - file.Offset;
            while (target.Length > 0)
            {
                int read = await RandomAccess.ReadAsync(handle, target, position, token);
                if (read == 0) throw new EndOfStreamException();
                target = target[read..];
                position += read;
            }
        }
        return data;
    }

    public void CountUpload(int bytes) => Interlocked.Add(ref _uploaded, bytes);

    /// <summary>Called about once a second.</summary>
    public void UpdateRate(double seconds)
    {
        long uploaded = Uploaded;
        if (seconds > 0) UploadRate += 0.35 * ((uploaded - _countedUpload) / seconds - UploadRate);
        if (UploadRate < 256) UploadRate = 0;
        _countedUpload = uploaded;
    }
}
