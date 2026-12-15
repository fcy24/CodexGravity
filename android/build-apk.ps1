# Build & sign CodexGravity.apk using local JDK 21 + Android SDK build-tools (zero Gradle bloat)
$ErrorActionPreference = 'Stop'

$root = Split-Path -Parent $PSScriptRoot
$androidDir = $PSScriptRoot
$sdkCandidates = @(
  $env:ANDROID_HOME,
  $env:ANDROID_SDK_ROOT,
  (Join-Path $env:LOCALAPPDATA 'Android\Sdk'),
  'C:\Android\Sdk',
  'C:\toolchain\android-sdk'
) | Where-Object { $_ -and (Test-Path $_) }
$sdkRoot = $sdkCandidates | Select-Object -First 1
if (-not $sdkRoot) { throw 'Android SDK not found. Set ANDROID_HOME or ANDROID_SDK_ROOT.' }

$buildTools = Get-ChildItem (Join-Path $sdkRoot 'build-tools') -Directory -ErrorAction SilentlyContinue |
  Sort-Object Name -Descending |
  Select-Object -First 1 -ExpandProperty FullName
$androidJar = Get-ChildItem (Join-Path $sdkRoot 'platforms') -Directory -ErrorAction SilentlyContinue |
  Sort-Object Name -Descending |
  ForEach-Object { Join-Path $_.FullName 'android.jar' } |
  Where-Object { Test-Path $_ } |
  Select-Object -First 1
$aapt2 = Join-Path $buildTools 'aapt2.exe'
$d8 = Join-Path $buildTools 'd8.bat'
$zipalign = Join-Path $buildTools 'zipalign.exe'
$apksigner = Join-Path $buildTools 'apksigner.bat'

if (-not (Test-Path $androidJar)) { throw "Missing $androidJar" }
if (-not (Test-Path $aapt2)) { throw "Missing $aapt2" }

$work = Join-Path $androidDir 'build'
$classesDir = Join-Path $work 'classes'
$dexDir = Join-Path $work 'dex'
$distDir = Join-Path $root 'dist'
New-Item -ItemType Directory -Force -Path $classesDir, $dexDir, $distDir | Out-Null

$manifest = Join-Path $androidDir 'app\src\main\AndroidManifest.xml'
$resDir = Join-Path $androidDir 'app\src\main\res'
$javaFiles = Get-ChildItem (Join-Path $androidDir 'app\src\main\java') -Recurse -Filter '*.java' | Select-Object -ExpandProperty FullName

Write-Output '[1/5] Compiling resources & linking AndroidManifest with aapt2...'
$unsignedApk = Join-Path $work 'unsigned.apk'
$resZip = Join-Path $work 'compiled_res.zip'
$linkArgs = @('link', '-o', $unsignedApk, '-I', $androidJar, '--manifest', $manifest, '--java', (Join-Path $work 'gen'), '--min-sdk-version', '26', '--target-sdk-version', '34')
if (Test-Path $resDir) {
  & $aapt2 compile --dir $resDir -o $resZip
  if ($LASTEXITCODE -ne 0) { throw 'aapt2 compile failed' }
  $linkArgs += $resZip
}
& $aapt2 @linkArgs
if ($LASTEXITCODE -ne 0) { throw 'aapt2 link failed' }

Write-Output '[2/5] Compiling Java sources with javac...'
& javac -source 8 -target 8 -encoding UTF-8 -cp $androidJar -d $classesDir $javaFiles
if ($LASTEXITCODE -ne 0) { throw 'javac failed' }

Write-Output '[3/5] Converting bytecode to DEX with d8...'
$classFiles = Get-ChildItem $classesDir -Recurse -Filter '*.class' | Select-Object -ExpandProperty FullName
& $d8 --min-api 26 --lib $androidJar --output $dexDir $classFiles
if ($LASTEXITCODE -ne 0) { throw 'd8 failed' }

Write-Output '[4/5] Packaging classes.dex & aligning APK...'
Add-Type -AssemblyName System.IO.Compression.FileSystem
$zip = [System.IO.Compression.ZipFile]::Open($unsignedApk, 'Update')
$existing = $zip.GetEntry('classes.dex')
if ($existing) { $existing.Delete() }
[System.IO.Compression.ZipFileExtensions]::CreateEntryFromFile($zip, (Join-Path $dexDir 'classes.dex'), 'classes.dex', 'Optimal') | Out-Null
$zip.Dispose()

$alignedApk = Join-Path $work 'aligned.apk'
& $zipalign -f -p 4 $unsignedApk $alignedApk
if ($LASTEXITCODE -ne 0) { throw 'zipalign failed' }

Write-Output '[5/5] Signing & verifying APK...'
$keystore = Join-Path $work 'codexgravity-debug.jks'
if (-not (Test-Path $keystore)) {
  & keytool -genkeypair -v -keystore $keystore -alias codexgravity -keyalg RSA -keysize 2048 -validity 10000 `
    -storepass android -keypass android -dname 'CN=CodexGravity,O=Personal,C=CN' | Out-Null
}

$finalApk = Join-Path $distDir 'CodexGravity.apk'
& $apksigner sign --ks $keystore --ks-key-alias codexgravity --ks-pass pass:android --key-pass pass:android --out $finalApk $alignedApk
if ($LASTEXITCODE -ne 0) { throw 'apksigner sign failed' }

& $apksigner verify --verbose $finalApk
if ($LASTEXITCODE -ne 0) { throw 'apksigner verify failed' }

Write-Output "APK_BUILT_OK: $finalApk ($([math]::Round((Get-Item $finalApk).Length / 1KB, 1)) KB)"
