# Windows PowerShell 5.1. Never substitute the Microsoft Software KSP.
$ErrorActionPreference = 'Stop'
$inputData = [Console]::In.ReadToEnd() | ConvertFrom-Json
$provider = [System.Security.Cryptography.CngProvider]::new('Microsoft Platform Crypto Provider')
if ($inputData.handle) {
    if ($inputData.handle -notmatch '^HarnessDock-[0-9a-f-]{36}$') { throw 'Invalid device key' }
    $key = [System.Security.Cryptography.CngKey]::Open($inputData.handle, $provider)
    try {
        $signer = [System.Security.Cryptography.ECDsaCng]::new($key)
        try {
            $signer.HashAlgorithm = [System.Security.Cryptography.CngAlgorithm]::Sha256
            [Convert]::ToBase64String($signer.SignData([Convert]::FromBase64String($inputData.message)))
        } finally { $signer.Dispose() }
    } finally { $key.Dispose() }
} else {
    $options = [System.Security.Cryptography.CngKeyCreationParameters]::new()
    $options.Provider = $provider
    $options.ExportPolicy = [System.Security.Cryptography.CngExportPolicies]::None
    $options.KeyUsage = [System.Security.Cryptography.CngKeyUsages]::Signing
    $name = 'HarnessDock-' + [guid]::NewGuid().ToString()
    $key = [System.Security.Cryptography.CngKey]::Create([System.Security.Cryptography.CngAlgorithm]::ECDsaP256, $name, $options)
    try {
        $blob = $key.Export([System.Security.Cryptography.CngKeyBlobFormat]::EccPublicBlob)
        if ($blob.Length -ne 72) { throw 'Expected P-256 public key' }
        $name
        [Convert]::ToBase64String([byte[]](@(4) + $blob[8..71]))
    } finally { $key.Dispose() }
}
