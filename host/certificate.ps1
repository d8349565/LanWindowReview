using namespace System.Security.Cryptography
using namespace System.Security.Cryptography.X509Certificates

param(
    [Parameter(Mandatory = $true)][string]$Directory,
    [Parameter(Mandatory = $true)][string]$Address
)

$ErrorActionPreference = 'Stop'

$Directory = [IO.Path]::GetFullPath($Directory)
$ip = [Net.IPAddress]::Parse($Address)
if ($ip.AddressFamily -ne [Net.Sockets.AddressFamily]::InterNetwork) { throw 'An IPv4 address is required.' }
$secret = [IO.File]::ReadAllText([IO.Path]::Combine($Directory, 'certificate-secret.txt'))
$rootPfx = [IO.Path]::Combine($Directory, 'issuer.pfx')
$publicName = (-join (0x4fe1, 0x4efb, 0x8bc1, 0x4e66 | ForEach-Object { [char]$_ })) + '.cer'
$rootCer = [IO.Path]::Combine($Directory, $publicName)
$leafPfx = [IO.Path]::Combine($Directory, ('listener-' + $ip.ToString() + '.pfx'))
$storage = [X509KeyStorageFlags]::EphemeralKeySet -bor [X509KeyStorageFlags]::Exportable
$start = [DateTimeOffset]::UtcNow.AddMinutes(-5)
$signature = [HashAlgorithmName]::SHA256
$padding = [RSASignaturePadding]::Pkcs1
$root = $null
$rootKey = $null
$leafKey = $null
$leaf = $null
$exportableLeaf = $null
$rng = $null

try {
    if ([IO.File]::Exists($rootPfx)) {
        $root = [X509Certificate2]::new($rootPfx, $secret, $storage)
    } else {
        $rootKey = [RSACng]::new(3072)
        $unique = [guid]::NewGuid().ToString('N').Substring(0, 8)
        $request = [CertificateRequest]::new(('CN=Lan Window Review ' + $unique), $rootKey, $signature, $padding)
        $request.CertificateExtensions.Add([X509BasicConstraintsExtension]::new($true, $true, 0, $true))
        $request.CertificateExtensions.Add([X509KeyUsageExtension]::new(([X509KeyUsageFlags]::KeyCertSign -bor [X509KeyUsageFlags]::CrlSign), $true))
        $request.CertificateExtensions.Add([X509SubjectKeyIdentifierExtension]::new($request.PublicKey, $false))
        $root = $request.CreateSelfSigned($start, $start.AddYears(5))
        [IO.File]::WriteAllBytes($rootPfx, $root.Export([X509ContentType]::Pfx, $secret))
    }
    if (![IO.File]::Exists($rootCer)) { [IO.File]::WriteAllBytes($rootCer, $root.Export([X509ContentType]::Cert)) }

    $leafKey = [RSACng]::new(2048)
    $leafRequest = [CertificateRequest]::new(('CN=' + $ip.ToString()), $leafKey, $signature, $padding)
    $leafRequest.CertificateExtensions.Add([X509BasicConstraintsExtension]::new($false, $false, 0, $true))
    $leafRequest.CertificateExtensions.Add([X509KeyUsageExtension]::new(([X509KeyUsageFlags]::DigitalSignature -bor [X509KeyUsageFlags]::KeyEncipherment), $true))
    $usage = [OidCollection]::new()
    [void]$usage.Add([Oid]::new('1.3.6.1.5.5.7.3.1'))
    $leafRequest.CertificateExtensions.Add([X509EnhancedKeyUsageExtension]::new($usage, $false))
    $san = [SubjectAlternativeNameBuilder]::new()
    $san.AddIpAddress($ip)
    $leafRequest.CertificateExtensions.Add($san.Build())
    $leafRequest.CertificateExtensions.Add([X509SubjectKeyIdentifierExtension]::new($leafRequest.PublicKey, $false))
    $serial = New-Object byte[] 16
    $rng = [RandomNumberGenerator]::Create()
    $rng.GetBytes($serial)
    $serial[0] = $serial[0] -band 0x7f
    $end = $start.AddDays(180)
    $rootExpiration = [DateTimeOffset]$root.NotAfter
    if ($end -gt $rootExpiration) { $end = $rootExpiration.AddMinutes(-1) }
    $leaf = $leafRequest.Create($root, $start, $end, $serial)
    $exportableLeaf = [RSACertificateExtensions]::CopyWithPrivateKey($leaf, $leafKey)
    [IO.File]::WriteAllBytes($leafPfx, $exportableLeaf.Export([X509ContentType]::Pfx, $secret))
} finally {
    foreach ($resource in @($rng, $exportableLeaf, $leaf, $leafKey, $root, $rootKey)) {
        if ($null -ne $resource) { $resource.Dispose() }
    }
}
