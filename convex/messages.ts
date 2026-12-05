import { v } from 'convex/values'
import { mutation, query } from './_generated/server'

export const list = query({
  args: {},
  handler: (ctx) => ctx.db.query('messages').order('asc').collect(),
})

export const send = mutation({
  args: {
    role: v.union(v.literal('user'), v.literal('assistant')),
    text: v.string(),
    runId: v.optional(v.string()),
    triage: v.optional(v.any()),
  },
  handler: (ctx, args) => ctx.db.insert('messages', args),
})
