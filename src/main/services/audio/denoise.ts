export function denoiseFilter(thresholdDb: number) {
  const floor = Math.min(-20, thresholdDb)
  const gate = 10 ** (thresholdDb / 20)
  return 'highpass=f=85,afftdn=nf=' + floor + ':tn=1,agate=threshold=' + gate + ':ratio=3:range=0.15:attack=10:release=180'
}
