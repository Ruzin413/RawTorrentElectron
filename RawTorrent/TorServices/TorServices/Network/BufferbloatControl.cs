using System.Diagnostics;
using System.Net;
using System.Net.NetworkInformation;
using System.Net.Sockets;

namespace TorServices.Network;

/// <summary>
/// Optional pacing that keeps the internet connection responsive.
/// Transferring flat out fills the router/ISP queue, and everything else on the line waits
/// behind it (bufferbloat). While enabled, this watches round-trip latency and paces blocks
/// across all torrents: slower as soon as latency climbs above its idle level, faster again
/// once it settles. While disabled, nothing is limited or measured.
/// </summary>
public sealed class BufferbloatControl
{
    public static BufferbloatControl Download { get; } = new(LatencyProbe.MeasureAsync, 128 * 1024, 1024 * 1024);
    // Home connections usually upload far slower than they download
    public static BufferbloatControl Upload { get; } = new(LatencyProbe.MeasureAsync, 32 * 1024, 256 * 1024);

    public static void SetAllEnabled(bool enabled)
    {
        Download.SetEnabled(enabled);
        Upload.SetEnabled(enabled);
    }

    private const double GoodDelayMs = 25;           // added latency below this: room to speed up
    private const double HighDelayMs = 45;           // added latency above this: slow down
    private const double SevereDelayMs = 200;
    private const int BaselineMinutes = 10;
    private static readonly TimeSpan Tick = TimeSpan.FromMilliseconds(300);

    private readonly Func<CancellationToken, Task<double?>> _probe;
    private readonly double _minLimit;   // bytes/s, so transfers never stall completely
    private readonly double _startLimit; // bytes/s, when there is no traffic to go by yet
    private readonly SemaphoreSlim _turnstile = new(1, 1);
    private readonly object _lock = new();

    private CancellationTokenSource? _loop;
    private volatile bool _enabled;
    private long _transferredBytes;
    private int _waiting;

    // Guarded by _lock
    private double _limit = double.PositiveInfinity;
    private double _tokens;
    private long _lastRefill = Stopwatch.GetTimestamp();
    private double _throughput;
    private double _ceiling;
    private bool _probingUp;
    private int _lostProbes;
    private readonly List<double> _samples = new();
    private readonly List<(long minute, double min)> _baselines = new();
    private double? _latency;

    public BufferbloatControl(Func<CancellationToken, Task<double?>> probe, double minLimit, double startLimit)
    {
        _probe = probe;
        _minLimit = minLimit;
        _startLimit = startLimit;
    }

    public bool Enabled => _enabled;

    public BufferbloatStatus GetStatus()
    {
        lock (_lock)
        {
            return new BufferbloatStatus(
                _enabled,
                _enabled ? _latency : null,
                _enabled && _baselines.Count > 0 ? Baseline() : null,
                _enabled && double.IsFinite(_limit) ? (long)_limit : null,
                _enabled && _latency == null && _lostProbes >= 3);
        }
    }

    public void SetEnabled(bool enabled)
    {
        lock (_lock)
        {
            if (_enabled == enabled) return;
            _loop?.Cancel();
            _loop = null;
            _samples.Clear();
            _baselines.Clear();
            _latency = null;
            _lostProbes = 0;
            _throughput = 0;
            _ceiling = 0;
            _probingUp = true;
            _tokens = 0;
            _lastRefill = Stopwatch.GetTimestamp();
            Interlocked.Exchange(ref _transferredBytes, 0);
            _limit = enabled ? _startLimit : double.PositiveInfinity;
            _enabled = enabled;
            if (!enabled) return;

            _loop = new CancellationTokenSource();
            var token = _loop.Token;
            _ = Task.Run(() => RunAsync(token), CancellationToken.None);
        }
    }

    /// <summary>Counts piece data that was transferred.</summary>
    public void OnTransferred(int bytes)
    {
        if (_enabled) Interlocked.Add(ref _transferredBytes, bytes);
    }

    /// <summary>Takes budget for a block if some is free right now and nobody is queued for it.</summary>
    public bool TryAcquire(int bytes)
    {
        if (!_enabled) return true;
        return Volatile.Read(ref _waiting) == 0 && TakeTokens(bytes) <= 0;
    }

    /// <summary>Waits, in turn, until there is budget for a block.</summary>
    public async Task WaitAsync(int bytes, CancellationToken token)
    {
        if (!_enabled) return;
        Interlocked.Increment(ref _waiting);
        try
        {
            await _turnstile.WaitAsync(token);
            try
            {
                while (true)
                {
                    double waitMs = TakeTokens(bytes);
                    if (waitMs <= 0) return;
                    // Short steps, so a new limit or switching off takes effect right away
                    await Task.Delay((int)Math.Clamp(Math.Ceiling(waitMs), 1, 100), token);
                }
            }
            finally { _turnstile.Release(); }
        }
        finally { Interlocked.Decrement(ref _waiting); }
    }

    /// <summary>Returns 0 when the budget was taken, otherwise the estimated wait in milliseconds.</summary>
    private double TakeTokens(int bytes)
    {
        lock (_lock)
        {
            if (!double.IsFinite(_limit)) return 0;
            long now = Stopwatch.GetTimestamp();
            double burst = Math.Max(64 * 1024, _limit * 0.1);
            _tokens = Math.Min(burst, _tokens + _limit * Stopwatch.GetElapsedTime(_lastRefill, now).TotalSeconds);
            _lastRefill = now;
            if (_tokens >= bytes)
            {
                _tokens -= bytes;
                return 0;
            }
            return (bytes - _tokens) / _limit * 1000;
        }
    }

    private async Task RunAsync(CancellationToken token)
    {
        long last = Stopwatch.GetTimestamp();
        int idleTicks = 0;
        try
        {
            while (!token.IsCancellationRequested)
            {
                long started = Stopwatch.GetTimestamp();
                long bytes = Interlocked.Exchange(ref _transferredBytes, 0);
                double seconds = Stopwatch.GetElapsedTime(last, started).TotalSeconds;
                last = started;

                bool active;
                lock (_lock)
                {
                    if (token.IsCancellationRequested) return;
                    if (seconds > 0) _throughput += 0.35 * (bytes / seconds - _throughput);
                    active = _throughput > 16 * 1024 || Volatile.Read(ref _waiting) > 0;
                }

                // With nothing downloading, an occasional probe is enough to know the idle latency
                if (active || idleTicks++ % 15 == 0)
                {
                    double? rtt = await _probe(token);
                    lock (_lock)
                    {
                        if (token.IsCancellationRequested) return;
                        Adjust(rtt, active);
                    }
                }

                var rest = Tick - Stopwatch.GetElapsedTime(started);
                if (rest > TimeSpan.Zero) await Task.Delay(rest, token);
            }
        }
        catch (OperationCanceledException) { }
    }

    private void Adjust(double? rtt, bool active)
    {
        if (rtt == null)
        {
            _lostProbes++;
            if (_baselines.Count == 0)
            {
                // Latency can't be measured on this network: don't limit blindly
                if (_lostProbes >= 3) _limit = double.PositiveInfinity;
                return;
            }
            // Probes that used to come back now get lost: the queue is overflowing
            if (active && _lostProbes >= 2) SlowDown(severe: true);
            return;
        }

        _lostProbes = 0;
        if (!double.IsFinite(_limit)) _limit = Math.Max(_startLimit, _throughput);

        long minute = Environment.TickCount64 / 60000;
        _baselines.RemoveAll(b => minute - b.minute >= BaselineMinutes);
        if (_baselines.Count > 0 && _baselines[^1].minute == minute)
            _baselines[^1] = (minute, Math.Min(_baselines[^1].min, rtt.Value));
        else
            _baselines.Add((minute, rtt.Value));

        _samples.Add(rtt.Value);
        if (_samples.Count > 3) _samples.RemoveAt(0);
        // The median ignores a single Wi-Fi hiccup
        double current = _samples.OrderBy(s => s).ElementAt(_samples.Count / 2);
        _latency = current;
        if (!active) return;

        double added = current - Baseline();
        if (added > HighDelayMs && (_samples.Count == 3 || _probingUp))
        {
            SlowDown(severe: added > SevereDelayMs);
        }
        else if (added < GoodDelayMs && _throughput > 0.6 * _limit)
        {
            // Quick at first, then gently once close to the speed that caused latency last time
            _limit *= _probingUp ? 1.2 : _limit < 0.9 * _ceiling ? 1.06 : 1.01;
        }
    }

    /// <param name="severe">A long queue has built up, e.g. because the line got slower: leave more room to drain it.</param>
    private void SlowDown(bool severe)
    {
        _probingUp = false;
        _ceiling = Math.Min(_limit, Math.Max(_throughput, _minLimit));
        _limit = Math.Max(_minLimit, _ceiling * (severe ? 0.5 : 0.75));
        _tokens = Math.Min(_tokens, 0);
        _samples.Clear(); // judge the new speed on fresh samples only
        _lostProbes = 0;
    }

    private double Baseline() => _baselines.Min(b => b.min);
}

public record BufferbloatStatus(bool Enabled, double? LatencyMs, double? BaselineMs, long? LimitBytesPerSecond, bool Unavailable);

/// <summary>Round-trip time to a public DNS resolver, i.e. across the home router and the ISP link.</summary>
internal static class LatencyProbe
{
    private const int TimeoutMs = 1000;
    private static readonly IPAddress Target = IPAddress.Parse("1.1.1.1");
    private static int _failedPings;

    public static async Task<double?> MeasureAsync(CancellationToken token)
    {
        // Some networks drop ping; a TCP handshake takes one round trip as well
        if (Volatile.Read(ref _failedPings) < 3)
        {
            try
            {
                using var ping = new Ping();
                var reply = await ping.SendPingAsync(Target, TimeoutMs);
                if (reply.Status == IPStatus.Success)
                {
                    Interlocked.Exchange(ref _failedPings, 0);
                    // RoundtripTime is in whole milliseconds, which is plenty here
                    return Math.Max(1, reply.RoundtripTime);
                }
            }
            catch (Exception ex) when (ex is PingException or SocketException or PlatformNotSupportedException) { }
            Interlocked.Increment(ref _failedPings);
            return null;
        }

        try
        {
            using var timeout = CancellationTokenSource.CreateLinkedTokenSource(token);
            timeout.CancelAfter(TimeoutMs);
            using var socket = new Socket(AddressFamily.InterNetwork, SocketType.Stream, ProtocolType.Tcp);
            var started = Stopwatch.GetTimestamp();
            await socket.ConnectAsync(new IPEndPoint(Target, 443), timeout.Token);
            return Stopwatch.GetElapsedTime(started).TotalMilliseconds;
        }
        catch (Exception ex) when (ex is SocketException or OperationCanceledException)
        {
            token.ThrowIfCancellationRequested();
            Interlocked.Exchange(ref _failedPings, 0); // try ping again next time
            return null;
        }
    }
}
