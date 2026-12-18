/**
 * 有上限的并发 map。文件夹写入实测:单个文件约 60 ms(关闭时 Chrome 要对整个文件做哈希和安全检查),
 * 顺序写 50 个约 3 s,16 路并发约 1 s —— 写回必须并发,但不能无上限地同时开几千个写入流。
 * 任一项失败就整体失败(已开始的会跑完),结果按输入顺序返回。
 */
export async function mapPool<T, R>(items: readonly T[], limit: number, fn: (item: T, index: number) => Promise<R>): Promise<R[]> {
  const results = new Array<R>(items.length)
  let next = 0
  let failure: { error: unknown } | null = null
  const worker = async () => {
    while (!failure && next < items.length) {
      const index = next++
      try {
        results[index] = await fn(items[index], index)
      } catch (error) {
        failure ??= { error }
      }
    }
  }
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, worker))
  if (failure) throw (failure as { error: unknown }).error
  return results
}
