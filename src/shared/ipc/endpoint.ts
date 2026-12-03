import { z } from 'zod'

export const endpoint = z.object({
  baseUrl: z.union([
    z.literal(''),
    z.url({ protocol: /^https?$/ }).refine((value) => {
      const url = URL.parse(value)
      return !!url && !url.username && !url.password && !url.search && !url.hash
    }, '服务地址不能包含密钥、查询参数或片段'),
  ]),
  model: z.string().trim().max(500),
  key: z.string().max(4096).optional(),
})
