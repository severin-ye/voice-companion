import type {MemoryView} from './types.js';

export function memoryListResponse(cards:MemoryView[]):MemoryView[] {
 // The list is a view, not an export of the extraction engine's working state.
 // Evidence lives in record.sources and remains complete. The canonical store,
 // sync receipts and full snapshots retain metadata and are not projected here.
 return cards.map(card=>card.record
  ? {...card,record:{...card.record,metadata:{}}}
  : card);
}
