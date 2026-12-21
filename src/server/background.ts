// Use the whole retained conversation regardless of the current search scope.
// A normal turn keeps a mixed conversation visible.
export function backgroundSql(id: 'c.id' | 'ranked."conversationId"') {
  return `(EXISTS (
    SELECT 1 FROM requests b WHERE b.conversation_id=${id} AND b.request_kind='memory'
  ) AND NOT EXISTS (
    SELECT 1 FROM requests normal WHERE normal.conversation_id=${id} AND normal.request_kind='turn'
  ))`;
}
