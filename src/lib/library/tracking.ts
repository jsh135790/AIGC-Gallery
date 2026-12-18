import type { DBCore, DBCoreMutateRequest, DBCoreMutateResponse, DBCoreTransaction, Middleware } from 'dexie'

/*
 * 文件夹模式下的改动记账:哪些行改过、还没写回文件夹。
 *
 * 做成 Dexie 的 DBCore 中间件,把 `dirty` 表**塞进同一个读写事务**里记账 ——
 * 行改动与「它需要写回」要么一起提交、要么一起回滚。若改成事务提交后再记,
 * 中间关掉页面就会留下一条文件夹永远不知道的改动(用户拍板:不允许只留在浏览器里的改动)。
 * Dexie Cloud 的变更追踪用的是同一个做法。
 *
 * 记的是「键」不是「改了什么」:写回时按键读当前行,存在就写文件,不存在就删文件。
 * 所以多记(事务回滚了但记账也一起回滚)、重复记都无害。
 */

export const TRACKED_TABLES = new Set(['artists', 'artistPages', 'aigcImages', 'aigcFolders', 'tags', 'media', 'canvases'])
export const DIRTY_TABLE = 'dirty'
/** 整表都要对一遍(clear / 范围删除时拿不到具体键) */
export const WHOLE_TABLE = '*'

export interface DirtyEntry { key: string }

export function dirtyKey(table: string, key: unknown) {
  return `${table}:${String(key)}`
}

export function parseDirtyKey(entry: string): { table: string; key: string } {
  const index = entry.indexOf(':')
  return { table: entry.slice(0, index), key: entry.slice(index + 1) }
}

function mutatedKeys(req: DBCoreMutateRequest, res: DBCoreMutateResponse): unknown[] | null {
  if (req.type === 'deleteRange') return null
  if (req.type === 'delete') return req.keys
  // add / put 的响应总带 results(自增主键只能从这里拿);失败的那几条可能是 undefined
  return (res.results ?? req.keys ?? []).filter(key => key !== undefined)
}

export function createTrackingMiddleware(isEnabled: () => boolean): Middleware<DBCore> {
  // 只有创建事务时就把 dirty 表带进来的事务才能记账;
  // 中途切换模式时,已经开着的事务按开的时候算,不会因为 dirty 不在范围里而抛错
  const tracked = new WeakSet<DBCoreTransaction>()
  return {
    stack: 'dbcore',
    name: 'folder-dirty-tracking',
    create(down) {
      return {
        ...down,
        transaction(stores, mode, options) {
          if (mode === 'readwrite' && isEnabled() && stores.some(store => TRACKED_TABLES.has(store)) && !stores.includes(DIRTY_TABLE)) {
            const trans = down.transaction([...stores, DIRTY_TABLE], mode, options)
            tracked.add(trans)
            return trans
          }
          return down.transaction(stores, mode, options)
        },
        table(name) {
          const table = down.table(name)
          if (!TRACKED_TABLES.has(name)) return table
          return {
            ...table,
            async mutate(req) {
              const res = await table.mutate(req)
              if (!tracked.has(req.trans)) return res
              const keys = mutatedKeys(req, res)
              const values = keys === null ? [{ key: dirtyKey(name, WHOLE_TABLE) }] : keys.map(key => ({ key: dirtyKey(name, key) }))
              if (values.length) await down.table(DIRTY_TABLE).mutate({ type: 'put', trans: req.trans, values })
              return res
            },
          }
        },
      }
    },
  }
}
