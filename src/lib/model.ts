// Prose and the canvas name a model without its provider; the data keeps the full provider:model ID.
export const modelName = (id: string) => id.slice(id.indexOf(":") + 1);
