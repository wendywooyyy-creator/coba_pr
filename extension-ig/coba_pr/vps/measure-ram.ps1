# Ukur RAM Chromium per profil (dipakai untuk uji jumlah akun per VPS)
$groups = @{}
$procs = Get-CimInstance Win32_Process -Filter "Name='chrome.exe'"
foreach ($p in $procs) {
    $idx = $p.CommandLine.IndexOf('--user-data-dir=')
    if ($idx -lt 0) { continue }
    $rest = $p.CommandLine.Substring($idx + 16)
    $dir = ($rest -split ' --')[0].Trim('"').Trim()
    $name = ($dir -split '\\')[-1]
    if (-not $groups.ContainsKey($name)) { $groups[$name] = @{ Count = 0; Bytes = 0 } }
    $groups[$name].Count += 1
    $groups[$name].Bytes += $p.WorkingSetSize
}
foreach ($k in $groups.Keys | Sort-Object) {
    $g = $groups[$k]
    "{0,-12} proses={1,-3} RAM={2} MB" -f $k, $g.Count, [math]::Round($g.Bytes / 1MB)
}
