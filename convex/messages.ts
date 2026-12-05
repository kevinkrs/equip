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

// "Setup was too light" on a triage result, kept with the row for later analysis.
export const tooLight = mutation({
  args: { id: v.id('messages') },
  handler: (ctx, { id }) => ctx.db.patch(id, { tooLight: true }),
})
