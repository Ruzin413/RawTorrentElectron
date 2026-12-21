using System.Text.Json;
using TorServices.Core;

namespace TorServices.Seeding;

public class SeedPeer
{
    public string Address { get; set; } = string.Empty;
    public string Client { get; set; } = string.Empty;
    public string TorrentId { get; set; } = string.Empty;
    public string Torrent { get; set; } = string.Empty;
    public long Bytes { get; set; }
    public int PieceCount { get; set; }
    /// <summary>One bit per piece this peer received completely, first piece in the highest bit.</summary>
    public byte[] Pieces { get; set; } = Array.Empty<byte>();
    public DateTime FirstSeen { get; set; }
    public DateTime LastSeen { get; set; }
}

/// <summary>One complete piece sent to one peer.</summary>
public class SeedPiece
{
    public DateTime Time { get; set; }
    public string Address { get; set; } = string.Empty;
    public string Torrent { get; set; } = string.Empty;
    public int Piece { get; set; }
}

/// <summary>What was uploaded during one minute, and the most peers connected at once.</summary>
public class SeedSample
{
    public long Minute { get; set; } // minutes since 1970, UTC
    public long Bytes { get; set; }
    public int Peers { get; set; }
}

/// <summary>
/// Remembers who downloaded from us, how much and which pieces, across restarts. Kept only on this computer;
/// peers are listed once they have received data, not for merely connecting.
/// </summary>
public sealed class SeedHistory
{
    private const int MaxPeers = 1000;
    private const int MaxLog = 2000;
    private const int MinutesKept = 24 * 60;

    private class Data
    {
        public List<SeedPeer> Peers { get; set; } = new();
        public List<SeedSample> Samples { get; set; } = new();
        public List<SeedPiece> Log { get; set; } = new();
    }

    private readonly string _path;
    private readonly object _lock = new();
    private readonly object _saveLock = new();
    private readonly Dictionary<(string address, string torrentId), SeedPeer> _peers = new();
    private readonly List<SeedSample> _samples = new();
    private readonly Queue<SeedPiece> _log = new(); // oldest first
    private bool _changed;

    public SeedHistory(string path)
    {
        _path = path;
        try
        {
            if (!File.Exists(path)) return;
            var data = JsonSerializer.Deserialize<Data>(File.ReadAllText(path)) ?? new Data();
            foreach (var peer in data.Peers) _peers[(peer.Address, peer.TorrentId)] = peer;
            _samples.AddRange(data.Samples.OrderBy(s => s.Minute));
            foreach (var entry in data.Log) _log.Enqueue(entry);
        }
        catch (Exception ex)
        {
            AppLogger.LogError("SEEDING", ex, "Could not read the seeding history; starting a new one");
        }
    }

    public void RecordUpload(string address, string client, string torrentId, string torrent, int bytes)
    {
        lock (_lock)
        {
            var now = DateTime.UtcNow;
            if (!_peers.TryGetValue((address, torrentId), out var peer))
            {
                if (_peers.Count >= MaxPeers)
                {
                    var oldest = _peers.MinBy(p => p.Value.LastSeen).Key;
                    _peers.Remove(oldest);
                }
                peer = new SeedPeer { Address = address, TorrentId = torrentId, FirstSeen = now };
                _peers[(address, torrentId)] = peer;
            }
            peer.Client = client;
            peer.Torrent = torrent;
            peer.Bytes += bytes;
            peer.LastSeen = now;
            CurrentSample().Bytes += bytes;
            _changed = true;
        }
    }

    /// <summary>Call after <see cref="RecordUpload"/> for the piece's last block.</summary>
    public void RecordPiece(string address, string torrentId, int piece, int pieceCount)
    {
        lock (_lock)
        {
            if (!_peers.TryGetValue((address, torrentId), out var peer)) return; // history was just cleared
            int size = (pieceCount + 7) / 8;
            if (peer.Pieces.Length != size) peer.Pieces = new byte[size];
            peer.PieceCount = pieceCount;
            peer.Pieces[piece / 8] |= (byte)(0x80 >> (piece % 8));
            _log.Enqueue(new SeedPiece { Time = DateTime.UtcNow, Address = address, Torrent = peer.Torrent, Piece = piece });
            while (_log.Count > MaxLog) _log.Dequeue();
            _changed = true;
        }
    }

    public void RecordConnected(int peers)
    {
        if (peers == 0) return;
        lock (_lock)
        {
            var sample = CurrentSample();
            if (peers <= sample.Peers) return;
            sample.Peers = peers;
            _changed = true;
        }
    }

    private SeedSample CurrentSample()
    {
        long minute = DateTimeOffset.UtcNow.ToUnixTimeSeconds() / 60;
        if (_samples.Count == 0 || _samples[^1].Minute != minute)
        {
            _samples.RemoveAll(s => s.Minute <= minute - MinutesKept);
            _samples.Add(new SeedSample { Minute = minute });
        }
        return _samples[^1];
    }

    /// <summary>Copies, most recent peer first.</summary>
    public (List<SeedPeer> peers, List<SeedSample> samples, List<SeedPiece> log) Snapshot()
    {
        lock (_lock)
        {
            return (
                _peers.Values.OrderByDescending(p => p.LastSeen).Select(p => new SeedPeer
                {
                    Address = p.Address, Client = p.Client, TorrentId = p.TorrentId, Torrent = p.Torrent,
                    Bytes = p.Bytes, PieceCount = p.PieceCount, Pieces = (byte[])p.Pieces.Clone(), FirstSeen = p.FirstSeen, LastSeen = p.LastSeen
                }).ToList(),
                _samples.Select(s => new SeedSample { Minute = s.Minute, Bytes = s.Bytes, Peers = s.Peers }).ToList(),
                _log.ToList());
        }
    }

    public void Clear()
    {
        lock (_lock)
        {
            _peers.Clear();
            _samples.Clear();
            _log.Clear();
            _changed = true;
        }
        Save();
    }

    public void Save()
    {
        lock (_saveLock)
        {
            lock (_lock)
            {
                if (!_changed) return;
                _changed = false;
            }
            var (peers, samples, log) = Snapshot();
            try
            {
                // Written next to the real file first, so a crash can't leave half a history behind
                File.WriteAllText(_path + ".tmp", JsonSerializer.Serialize(new Data { Peers = peers, Samples = samples, Log = log }));
                File.Move(_path + ".tmp", _path, overwrite: true);
            }
            catch (Exception ex) when (ex is IOException or UnauthorizedAccessException)
            {
                lock (_lock) _changed = true;
                AppLogger.LogError("SEEDING", ex, "Could not save the seeding history");
            }
        }
    }
}
