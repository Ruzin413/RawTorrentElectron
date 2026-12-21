using Microsoft.AspNetCore.Mvc;
using TorServices.Network;
using TorServices.Seeding;
using TorServices.Services;

namespace TorServices.Controllers;

[ApiController]
[Route("api/[controller]")]
public class NetworkController : ControllerBase
{
    public record SwitchRequest(bool Enabled);

    private readonly SeedManager _seeds;

    public NetworkController(TorrentService torrents) => _seeds = torrents.Seeds;

    [HttpGet("bufferbloat")]
    public ActionResult<BufferbloatStatus> GetBufferbloat() => Ok(BufferbloatControl.Download.GetStatus());

    [HttpPost("bufferbloat")]
    public ActionResult<BufferbloatStatus> SetBufferbloat([FromBody] SwitchRequest request)
    {
        BufferbloatControl.SetAllEnabled(request.Enabled);
        return GetBufferbloat();
    }

    [HttpGet("seeding")]
    public ActionResult<SeedingStatus> GetSeeding() => Ok(_seeds.GetStatus());

    [HttpPost("seeding")]
    public ActionResult<SeedingStatus> SetSeeding([FromBody] SwitchRequest request)
    {
        _seeds.SetEnabled(request.Enabled);
        return GetSeeding();
    }

    [HttpGet("seeding/history")]
    public ActionResult<SeedingHistory> GetSeedingHistory() => Ok(_seeds.GetHistory());

    [HttpDelete("seeding/history")]
    public IActionResult ClearSeedingHistory()
    {
        _seeds.ClearHistory();
        return Ok();
    }
}
