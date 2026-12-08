// Captured from apps/knowledge-ui/src/api/saveDoc.ts (read-only context during audit)
export interface SaveDocPayload {
  id: number;
  title?: string;
  body: string;
}

export async function saveDocument(payload: SaveDocPayload) {
  // Bug: when only body is edited, payload.title is omitted (undefined),
  // causing TypeError: Cannot read properties of undefined (reading 'trim').
  const normalizedTitle = payload.title.trim();
  return db.docs.update(payload.id, {
    title: normalizedTitle,
    body: payload.body,
  });
}
