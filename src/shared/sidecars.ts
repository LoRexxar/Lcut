export const binaries = {
  ffmpeg: { file: 'ffmpeg.exe', args: ['-version'], version: '8.0.1' },
  ffprobe: { file: 'ffprobe.exe', args: ['-version'], version: '8.0.1' },
  rclone: { file: 'rclone.exe', args: ['version'], version: '1.72.1' },
  'sherpa-onnx': { file: 'sherpa/sherpa-onnx-offline.exe', args: ['--help'], version: '1.12.23' },
  biliup: { file: 'biliup.exe', args: ['--version'], version: '1.3.6' },
} as const

export type BinaryName = keyof typeof binaries
export const binaryNames = Object.keys(binaries) as BinaryName[]
export const encoders = ['h264_nvenc', 'h264_qsv', 'h264_amf'] as const
