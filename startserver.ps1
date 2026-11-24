$projectRoot = Split-Path -Parent $PSCommandPath

Push-Location (Join-Path $projectRoot 'webapp')
try {
  npm run build
  if ($LASTEXITCODE -ne 0) {
    exit $LASTEXITCODE
  }
}
finally {
  Pop-Location
}

Push-Location (Join-Path $projectRoot 'backend')
try {
  cargo run
  exit $LASTEXITCODE
}
finally {
  Pop-Location
}
