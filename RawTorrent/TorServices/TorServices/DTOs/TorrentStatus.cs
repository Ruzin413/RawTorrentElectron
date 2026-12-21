namespace TorServices.DTOs;

public class TorrentStatus
{
    public string Id { get; set; } = string.Empty;
    public string Name { get; set; } = string.Empty;
    public double Progress { get; set; }
    public int ActivePeers { get; set; }
    public string Status { get; set; } = "Initializing";
    public long TotalSize { get; set; }
    public int CompletedPieces { get; set; }
    public int TotalPieces { get; set; }
    public string? ClientId { get; set; }
    public string? OutputDir { get; set; }
    /// <summary>The downloaded file or folder itself, inside OutputDir.</summary>
    public string? DataPath { get; set; }
    public bool Seeding { get; set; }
    public long UploadSpeed { get; set; }
    public long Uploaded { get; set; }
}
