import { decode, encode } from '@msgpack/msgpack';
import { decodeHashFromBase64, encodeHashToBase64, type ActionHash, type Link } from '@holochain/client'
import { PagingParams } from './types.js'
import { getEntryFromStore, addEntryToStore, updateLatestRevision } from './store.js';

type ExtractIdsOutput = {
  id: string;
  revisionId: string;
  entry: any;
}

type ExtractIdsInput = {
  id: string;
  revisionId: string;
  [key: string]: any;
}

export function extractIds(obj: ExtractIdsInput): ExtractIdsOutput {
  // extract the ids from the object
  let id = obj.id
  let revisionId = obj.revisionId
  let output = {id, revisionId, entry: {}}
  let args = { ...obj } as Partial<typeof obj>
  delete args.id
  delete args.revisionId
  output.entry = args
  return output
}

// get_links doesn't define an order for simultaneous links. Use the same
// tie-breaker for selecting the latest revision and for walking the connection.
function compareLinks(a: Link, b: Link): number {
  if (a.timestamp !== b.timestamp) return a.timestamp - b.timestamp
  for (let i = 0; i < a.create_link_hash.length; i++) {
    const diff = a.create_link_hash[i] - b.create_link_hash[i]
    if (diff !== 0) return diff
  }
  return 0
}

function linkCursor(link: Link): string {
  return encodeHashToBase64(encode([link.timestamp, link.create_link_hash]))
}

export async function getPaginatedCollection(
  cell: any,
  linkFunc: string,
  payload: string | null,
  { first, after, last, before }: PagingParams
) {
  if (first != null && first < 0) throw new Error('first must be non-negative')
  if (last != null && last < 0) throw new Error('last must be non-negative')

  const links = (await getCollectionLinks(cell, linkFunc, payload)).sort(compareLinks)
  // Relay applies exclusive cursor bounds first, then first, then last.
  let start = after == null ? 0 : links.findIndex(link => linkCursor(link) === after) + 1
  const beforeIndex = before == null ? -1 : links.findIndex(link => linkCursor(link) === before)
  let end = beforeIndex === -1 ? links.length : Math.max(start, beforeIndex)
  if (first != null) end = Math.min(end, start + first)
  if (last != null) start = Math.max(start, end - last)

  // Cache hits can precede fetched records, and the zome omits missing ones.
  // Match by revision so a node always gets its own link's cursor.
  const page = links.slice(start, end)
  const entries = await getEntries(cell, page)
  const byRevision = new Map(entries.map(entry => [entry.revisionId, entry]))
  const edges = page.flatMap(link => {
    const node = byRevision.get(encodeHashToBase64(link.target))
    return node ? [{ cursor: linkCursor(link), node }] : []
  })

  return {
    edges,
    pageInfo: {
      startCursor: edges[0]?.cursor ?? null,
      endCursor: edges[edges.length - 1]?.cursor ?? null,
      hasPreviousPage: start > 0,
      hasNextPage: end < links.length,
      pageLimit: first ?? last ?? null,
      totalCount: null,
    },
  }
}

export async function getCollectionLinks(cell: any, linkFunc: string, payload: any): Promise<Link[]> {
  const links: Link[] = await cell.callZome({
    zome_name: 'hrea',
    fn_name: linkFunc,
    payload,
  })
  const latest = new Map<string, Link>()
  for (const link of links) {
    const id = encodeHashToBase64(link.tag)
    const previous = latest.get(id)
    if (!previous || compareLinks(previous, link) < 0) latest.set(id, link)
  }
  return Array.from(latest.values())
}

export async function getCollection(cell: any, linkFunc: string, payload: any) {
  return getEntries(cell, await getCollectionLinks(cell, linkFunc, payload))
}

export async function getEntries(cell: any, list: Link[]) {
  // for each entry in the list, check the store, and if not found, fetch it
  let entries: any[] = []
  let toFetch: string[] = []

  list.forEach((link) => {
    const revisionId = encodeHashToBase64(link.target)
    let entry = getEntryFromStore(revisionId)
    if (entry) {
      entries.push(entry)
      // console.log("======================got entry from store=======================", entry)
    } else {
      toFetch.push(revisionId)
      // console.log("--------------------------fetching entry from zome---------------------", revisionId)
    }
  })

  if (toFetch.length > 0) {
    let entriesRes = await cell.callZome({
      zome_name: 'hrea',
      fn_name: 'get_generic_entries',
      payload: toFetch,
    })

    entriesRes.forEach((res: any) => {
      if (res?.entry?.Present) {
        const decoded = decode(res.entry.Present.entry)
        const camelCased = snakeToCamel(decoded)
        const withIds = {
          ...camelCased, 
          // @ts-ignore
          id: decoded?.id ? encodeHashToBase64(decoded.id) : encodeHashToBase64(res.signed_action.hashed.hash), 
          revisionId: encodeHashToBase64(res.signed_action.hashed.hash),
          meta: {
            retrievedRevision: {
              id: encodeHashToBase64(res.signed_action.hashed.hash),
              time: actionTimestamp(res.signed_action.hashed.content),
            }
          }
        }
        const withFormattedDates = formatDates(withIds)
        addEntryToStore(withIds.revisionId, withFormattedDates)
        updateLatestRevision(
          withFormattedDates.id,
          withFormattedDates
        )
        entries.push(withFormattedDates)
      } else {
        console.log(`No entry for items (${list})`, res)
      }
    })
  }
  return entries
}

/**
 * Timestamp of a signed action, across the 0.6 and 0.7 action shapes.
 *
 * Holochain 0.7 splits an Action into `{ header, data }`: the fields every
 * variant shares (author, timestamp, action_seq, prev_action) moved under
 * `header`, and the variant payload under `data`. On 0.6 they sat flat on
 * `content`. Reading only the 0.7 path would break any consumer still on 0.6,
 * and reading only the 0.6 path is what made `meta.retrievedRevision.time`
 * come back empty on 0.7.
 */
export function actionTimestamp(content: any): any {
  return content?.header?.timestamp ?? content?.timestamp
}

export function formatResItem(resItem: any, id: string) {
  if (!resItem?.entry?.Present?.entry) { return null }
  let decoded = decode(resItem.entry.Present.entry)
  let camel = snakeToCamel(decoded)
  let withId = {
    ...camel, 
    id:  id,
    revisionId: encodeHashToBase64(resItem.signed_action.hashed.hash),
    meta: {
      retrievedRevision: {
        id: encodeHashToBase64(resItem.signed_action.hashed.hash),
        time: actionTimestamp(resItem.signed_action.hashed.content),
      }
    }
  }
  let encoded = formatDates(withId)
  return encoded
}

export function snakeToCamelString(str: string) {
  // convert a snake_case string to camelCase
  return str.replace(/_([a-z])/g, function (g) { return g[1].toUpperCase(); });
}

export function snakeToCamel(lib: any): any {
  // Recursively convert all keys from snake_case to camelCase
  // Do not convert if it's a hash (object with only numeric keys)
  if (Array.isArray(lib)) {
    return lib.map(snakeToCamel);
  } else if (lib !== null && typeof lib === 'object') {
    // Check if all keys are numeric (hash object)
    const keys = Object.keys(lib);
    const allNumeric = keys.length > 0 && keys.every(k => /^\d+$/.test(k));
    if (allNumeric) {
      return lib;
    }
    let camel: any = {};
    for (let key in lib) {
      let camelKey = key.replace(/_([a-z])/g, function (g) { return g[1].toUpperCase(); });
      // convert rea_action
      if (camelKey === "reaAction") {
        camelKey = "action";
      }
      const value = lib[key];
      camel[camelKey] = (typeof value === 'object' && value !== null)
        ? snakeToCamel(value)
        : value;
    }
    return camel;
  }
  return lib;
}

export function camelToSnake(lib: any): any {
  // Recursively convert all keys from camelCase to snake_case
  if (Array.isArray(lib)) {
    return lib.map(camelToSnake);
  } else if (lib !== null && typeof lib === 'object') {
    let snake: any = {};
    for (let key in lib) {
      let snakeKey = key.replace(/([A-Z])/g, "_$1").toLowerCase();
      // convert action
      if (snakeKey === "action") {
        snakeKey = "rea_action";
      }
      // turn null values into undefined
      let value = lib[key] === null ? undefined : lib[key];
      // recursively convert objects and arrays
      if (typeof value === 'object' && value !== null) {
        value = camelToSnake(value);
      }
      snake[snakeKey] = value;
    }
    return snake;
  }
  return lib;
}

export function detectQuantityValueField(field: any) {
  if (field.has_numerical_value !== undefined && field.has_unit !== undefined) {
    return true
  }
  return false
}

export function decodePotentialQuantityValueField(field: any) {
  if (field.hasNumericalValue !== undefined && field.hasUnit !== undefined) {
    return {
      has_numerical_value: field.hasNumericalValue,
      has_unit: field.hasUnit?.id ? field.hasUnit.id : (field.hasUnit ? field.hasUnit : null)
    }
  }
  return field
}

export function findAndDecodeQuantityValueFields(obj: any) {
  for (let key in obj) {
    if (typeof obj[key] === 'object' && obj[key] !== null) {
      if (obj[key].hasNumericalValue !== undefined && obj[key].hasUnit !== undefined) {
        obj[key] = decodePotentialQuantityValueField(obj[key])
      }
    }
  }
  return obj
}

// const dateFields = ['due', 'hasBeginning', 'hasEnd', 'hasPointInTime']
// export function formatDates(obj: any) {
//   dateFields.forEach(field => {
//     if (obj[field]) {
//       obj[field] = new Date(obj[field] / 1000)
//     }
//   })
//   return obj
// }

// export function reverseFormatDates(obj: any) {
//   dateFields.forEach(field => {
//     if (obj[field]) {
//       obj[field] = new Date(obj[field]).getTime() * 1000
//     }
//   })
//   return obj
// }
const dateFields = ['due', 'hasBeginning', 'hasEnd', 'hasPointInTime']
export function formatDates(obj: any) {
  dateFields.forEach(field => {
    if (obj[field]) {
      // Only convert if not already a Date
      if (!(obj[field] instanceof Date)) {
        // if it is a number, assume it's a timestamp
        if (typeof obj[field] === 'number') {
          obj[field] = new Date(obj[field] / 1000)
        } else if (typeof obj[field] === 'string') {
          // if it's a string, try to parse it as a date
          const parsedDate = new Date(obj[field])
          if (!isNaN(parsedDate.getTime())) {
            obj[field] = parsedDate
          }
        }
      }
    }
  })
  return obj
}

export function reverseFormatDates(obj: any) {
  dateFields.forEach(field => {
    if (obj[field]) {
      // Only convert if not already a number (timestamp)
      if (obj[field] instanceof Date) {
        obj[field] = obj[field].getTime() * 1000
      } else if (typeof obj[field] === 'string') {
        // if it's a string, try to parse it as a date
        const parsedDate = new Date(obj[field])
        if (!isNaN(parsedDate.getTime())) {
          obj[field] = parsedDate.getTime() * 1000
        }
      }
    }
  })
  return obj
}

export function pluralize(str: string) {
  if (str === 'person') {
    return 'people'
  } else if (str.endsWith('s')) {
    return str + 'es'
  } else if (str.endsWith('y')) {
    return str.slice(0, -1) + 'ies'
  } else if (str.endsWith('o')) {
    return str + 'es'
  } else if (str.endsWith('ch')) {
    return str + 'es'
  } else if (str.endsWith('sh')) {
    return str + 'es'
  } else {
    return str + 's'
  }
}

export function decodeHashFields(obj: any, hashFields: string[]) {
  hashFields.forEach(field => {
    if (obj[field]) {
      const decodedField = decodeHashFromBase64(obj[field])
      obj[field] = decodedField
      obj[`${field}Id`] = decodedField
    }
  })
  return obj
}

const actions = {
  "dropoff": {
    id: "dropoff",
    label: "dropoff",
    resourceEffect: "decrement",
    onhandEffect: "decrement",
    inputOutput: "output",
    pairsWith: "pickup"
  },
  "pickup": {
    id: "pickup",
    label: "pickup",
    resourceEffect: "increment",
    onhandEffect: "increment",
    inputOutput: "input",
    pairsWith: "dropoff"
  },
  "consume": {
    id: "consume",
    label: "consume",
    resourceEffect: "decrement",
    onhandEffect: "decrement",
    inputOutput: "input",
    pairsWith: "notApplicable"
  },
  "use": {
    id: "use",
    label: "use",
    resourceEffect: "noEffect",
    onhandEffect: "noEffect",
    inputOutput: "input",
    pairsWith: "notApplicable"
  },
  "work": {
    id: "work",
    label: "work",
    resourceEffect: "noEffect",
    onhandEffect: "noEffect",
    inputOutput: "input",
    pairsWith: "notApplicable"
  },
  "cite": {
    id: "cite",
    label: "cite",
    resourceEffect: "noEffect",
    onhandEffect: "noEffect",
    inputOutput: "input",
    pairsWith: "notApplicable"
  },
  "produce": {
    id: "produce",
    label: "produce",
    resourceEffect: "increment",
    onhandEffect: "increment",
    inputOutput: "output",
    pairsWith: "notApplicable"
  },
  "accept": {
    id: "accept",
    label: "accept",
    resourceEffect: "noEffect",
    onhandEffect: "decrement",
    inputOutput: "input",
    pairsWith: "modify"
  },
  "modify": {
    id: "modify",
    label: "modify",
    resourceEffect: "noEffect",
    onhandEffect: "increment",
    inputOutput: "output",
    pairsWith: "accept"
  },
  "pass": {
    id: "pass",
    label: "pass",
    resourceEffect: "noEffect",
    onhandEffect: "noEffect",
    inputOutput: "output",
    pairsWith: "accept"
  },
  "fail": {
    id: "fail",
    label: "fail",
    resourceEffect: "noEffect",
    onhandEffect: "noEffect",
    inputOutput: "output",
    pairsWith: "accept"
  },
  "combine": {
    id: "combine",
    label: "combine",
    resourceEffect: "noEffect",
    onhandEffect: "decrement",
    inputOutput: "input",
    pairsWith: "notApplicable"
  },
  "separate": {
    id: "separate",
    label: "separate",
    resourceEffect: "noEffect",
    onhandEffect: "increment",
    inputOutput: "output",
    pairsWith: "notApplicable"
  },
  "copy": {
    id: "copy",
    label: "copy",
    resourceEffect: "increment",
    onhandEffect: "increment",
    inputOutput: "notApplicable",
    pairsWith: "notApplicable"
  },
  "deliver-service": {
    id: "deliver-service",
    label: "deliver-service",
    resourceEffect: "noEffect",
    onhandEffect: "noEffect",
    inputOutput: "output",
    pairsWith: "notApplicable"
  },
  "transfer-all-rights": {
    id: "transfer-all-rights",
    label: "transfer-all-rights",
    resourceEffect: "decrementIncrement",
    onhandEffect: "noEffect",
    inputOutput: "notApplicable",
    pairsWith: "notApplicable"
  },
  "transfer-custody": {
    id: "transfer-custody",
    label: "transfer-custody",
    resourceEffect: "noEffect",
    onhandEffect: "decrementIncrement",
    inputOutput: "notApplicable",
    pairsWith: "notApplicable"
  },
  "transfer": {
    id: "transfer",
    label: "transfer",
    resourceEffect: "decrementIncrement",
    onhandEffect: "decrementIncrement",
    inputOutput: "notApplicable",
    pairsWith: "notApplicable"
  },
  "move": {
    id: "move",
    label: "move",
    resourceEffect: "decrementIncrement",
    onhandEffect: "decrementIncrement",
    inputOutput: "notApplicable",
    pairsWith: "notApplicable"
  },
  "raise": {
    id: "raise",
    label: "raise",
    resourceEffect: "increment",
    onhandEffect: "increment",
    inputOutput: "notApplicable",
    pairsWith: "notApplicable"
  },
  "lower": {
    id: "lower",
    label: "lower",
    resourceEffect: "decrement",
    onhandEffect: "decrement",
    inputOutput: "notApplicable",
    pairsWith: "notApplicable"
  }
}

export function getAction(id: string) {
  return actions[id]
}
