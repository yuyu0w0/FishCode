$ErrorActionPreference = 'Stop'
$key = Read-Host 'DeepSeek API Key' -AsSecureString
if ($key.Length -eq 0) {
    $key.Dispose()
    throw 'DeepSeek API Key is required.'
}

$previousKey = [Environment]::GetEnvironmentVariable('DEEPSEEK_API_KEY', 'Process')
try {
    $env:DEEPSEEK_API_KEY = [System.Net.NetworkCredential]::new('', $key).Password
    node (Join-Path $PSScriptRoot 'compactor-smoke.ts')
    if ($LASTEXITCODE -ne 0) {
        throw "Compactor smoke test failed (exit $LASTEXITCODE)."
    }
} finally {
    [Environment]::SetEnvironmentVariable('DEEPSEEK_API_KEY', $previousKey, 'Process')
    $key.Dispose()
}
