// Bridge test fixture: the smallest honest "model" — it echoes the prompt.
process.stdout.write((process.env.CELLS_PROMPT ?? '').toUpperCase())
