$ErrorActionPreference = "Stop"

$Sdk = "$env:LOCALAPPDATA\Android\Sdk"
$BuildTools = "$Sdk\build-tools\35.0.0"
$AndroidJar = "$Sdk\platforms\android-35\android.jar"

$AppDir = "d:\IA PROG\BOLA 8 - PROGRAMA BILLAR\android_tv_app"
$BuildDir = "$AppDir\build"
$GenDir = "$BuildDir\gen"
$ObjDir = "$BuildDir\obj"
$DexDir = "$BuildDir\dex"
$OutApk = "d:\IA PROG\BOLA 8 - PROGRAMA BILLAR\Bola8TV_v3.apk"

if (Test-Path $BuildDir) { Remove-Item $BuildDir -Recurse -Force }
New-Item -ItemType Directory -Path $GenDir, $ObjDir, $DexDir -Force | Out-Null

Write-Host "[1/6] Compilando recursos con aapt2..."
& "$BuildTools\aapt2.exe" compile --dir "$AppDir\res" -o "$BuildDir\res.zip"
if ($LASTEXITCODE -ne 0) { throw "aapt2 compile failed" }

Write-Host "[2/6] Enlazando recursos y AndroidManifest.xml..."
& "$BuildTools\aapt2.exe" link -o "$BuildDir\unaligned.apk" `
  -I $AndroidJar `
  --manifest "$AppDir\AndroidManifest.xml" `
  --java $GenDir `
  -R "$BuildDir\res.zip" `
  --auto-add-overlay
if ($LASTEXITCODE -ne 0) { throw "aapt2 link failed" }

Write-Host "[3/6] Compilando Java con javac..."
$JavaFiles = Get-ChildItem "$AppDir\src", $GenDir -Filter "*.java" -Recurse | ForEach-Object { $_.FullName }
& javac -encoding UTF-8 -source 11 -target 11 -classpath $AndroidJar -d $ObjDir @JavaFiles
if ($LASTEXITCODE -ne 0) { throw "javac failed" }

Write-Host "[4/6] Generando classes.dex con d8..."
$ClassFiles = Get-ChildItem $ObjDir -Filter "*.class" -Recurse | ForEach-Object { $_.FullName }
& "$BuildTools\d8.bat" --min-api 21 --lib $AndroidJar --output $DexDir @ClassFiles
if ($LASTEXITCODE -ne 0) { throw "d8 failed" }

Write-Host "[5/6] Empaquetando classes.dex y alineando con zipalign..."
python -c "
import zipfile
with zipfile.ZipFile(r'$BuildDir\unaligned.apk', 'a') as z:
    z.write(r'$DexDir\classes.dex', 'classes.dex')
"
& "$BuildTools\zipalign.exe" -p -f 4 "$BuildDir\unaligned.apk" "$BuildDir\aligned.apk"
if ($LASTEXITCODE -ne 0) { throw "zipalign failed" }

Write-Host "[6/6] Firmando APK con apksigner..."
$Keystore = "$AppDir\bola8_tv.keystore"
if (-not (Test-Path $Keystore)) {
  & keytool -genkeypair -v -keystore $Keystore -alias bola8tv -keyalg RSA -keysize 2048 -validity 10000 -storepass bola81234 -keypass bola81234 -dname "CN=BOLA8PRO, O=BOLA8, C=BO"
}
& "$BuildTools\apksigner.bat" sign --ks $Keystore --ks-pass pass:bola81234 --key-pass pass:bola81234 --out $OutApk "$BuildDir\aligned.apk"
if ($LASTEXITCODE -ne 0) { throw "apksigner failed" }

Write-Host "APK compilada y firmada: $OutApk"
