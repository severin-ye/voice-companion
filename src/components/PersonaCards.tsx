import { useState } from "react";
import { ChevronDown, ChevronUp, GripVertical, PencilLine, Plus, Trash2 } from "lucide-react";
import type { PersonaCardDocument } from "../lib/api.js";

type Props = {
  document: PersonaCardDocument;
  onChange: (document: PersonaCardDocument) => void;
};

export function PersonaCards({ document, onChange }: Props) {
  const [editingId, setEditingId] = useState<string>();
  const [draggingId, setDraggingId] = useState<string>();

  const replaceCard = (id: string, patch: Partial<PersonaCardDocument["cards"][number]>) => {
    onChange({ ...document, cards: document.cards.map((card) => card.id === id ? { ...card, ...patch } : card) });
  };
  const move = (from: number, to: number) => {
    if (from === to || to < 0 || to >= document.cards.length) return;
    const cards = [...document.cards];
    const [card] = cards.splice(from, 1);
    cards.splice(to, 0, card);
    onChange({ ...document, cards });
  };

  return <div className="persona-cards">
    <div className="persona-card-list">
      {document.cards.map((card, index) => <article
        className={`persona-card ${editingId === card.id ? "editing" : ""}`}
        key={card.id}
        draggable
        onDragStart={() => setDraggingId(card.id)}
        onDragOver={(event) => event.preventDefault()}
        onDrop={() => {
          const from = document.cards.findIndex((item) => item.id === draggingId);
          if (from >= 0) move(from, index);
          setDraggingId(undefined);
        }}
      >
        <div className="persona-card-head">
          <GripVertical aria-hidden="true" />
          <button className="persona-card-title" onClick={() => setEditingId(editingId === card.id ? undefined : card.id)}>
            <span>{index + 1}</span>{card.title}
          </button>
          <button
            className={`persona-card-edit ${editingId === card.id ? "active" : ""}`}
            aria-label={`编辑人设卡片：${card.title}`}
            aria-expanded={editingId === card.id}
            onClick={() => setEditingId(editingId === card.id ? undefined : card.id)}
          >
            <PencilLine aria-hidden="true" />
            <span>{editingId === card.id ? "收起" : "编辑"}</span>
          </button>
          <button aria-label="上移卡片" disabled={index === 0} onClick={() => move(index, index - 1)}><ChevronUp /></button>
          <button aria-label="下移卡片" disabled={index === document.cards.length - 1} onClick={() => move(index, index + 1)}><ChevronDown /></button>
          <button aria-label="删除人设卡片" onClick={() => {
            if (!window.confirm(`确定删除“${card.title}”整张人设卡片吗？`)) return;
            onChange({ ...document, cards: document.cards.filter((item) => item.id !== card.id) });
          }}><Trash2 /></button>
        </div>
        {editingId === card.id ? <div className="persona-card-editor">
          <label>卡片标题<input value={card.title} onChange={(event) => replaceCard(card.id, { title: event.target.value })} /></label>
          <label>卡片正文<textarea value={card.body} onChange={(event) => replaceCard(card.id, { body: event.target.value })} spellCheck={false} /></label>
          <button className="secondary-action" onClick={() => setEditingId(undefined)}>完成编辑</button>
        </div> : <p>{card.body.replace(/[#*_>`-]/g, " ").trim().slice(0, 110)}{card.body.length > 110 ? "…" : ""}</p>}
      </article>)}
    </div>
    <button className="secondary-action add-persona-card" onClick={() => {
      const card = { id: crypto.randomUUID(), title: "新章节", body: "请填写这一章的人设内容。" };
      onChange({ ...document, cards: [...document.cards, card] });
      setEditingId(card.id);
    }}><Plus size={16} />添加卡片</button>
  </div>;
}
