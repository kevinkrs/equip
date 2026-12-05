import { defineSchema, defineTable } from 'convex/server'
import { v } from 'convex/values'

export default defineSchema({
  messages: defineTable({
    role: v.union(v.literal('user'), v.literal('assistant')),
    text: v.string(),
    runId: v.optional(v.string()),
    triage: v.optional(v.any()),
    // Set by the "Setup was too light" button (D-029).
    tooLight: v.optional(v.boolean()),
  }),
})
