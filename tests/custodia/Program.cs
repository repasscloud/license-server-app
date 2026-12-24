// Reads {"keys":[{"keyId","publicKey"}],"now":"…","files":["…"]} from stdin and prints one result per file.
using System.Text;
using System.Text.Json;
using Custodia.Infrastructure.Licensing;

var web = new JsonSerializerOptions(JsonSerializerDefaults.Web);
var input = JsonSerializer.Deserialize<Input>(Console.In.ReadToEnd(), web)!;
var verifier = new LicenceVerifier(input.Keys);
Console.WriteLine(JsonSerializer.Serialize(input.Files.Select(file =>
{
    try { return new Result(verifier.Verify(Encoding.UTF8.GetBytes(file), input.Now), null); }
    catch (LicenceException e) { return new Result(null, e.Message); }
}), web));

internal sealed record Input(List<TrustedKey> Keys, DateTimeOffset Now, List<string> Files);
internal sealed record Result(LicenceClaims? Claims, string? Problem);
