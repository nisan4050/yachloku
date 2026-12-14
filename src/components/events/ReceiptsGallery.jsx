import { useEffect, useMemo, useState } from 'react';
import { isImageUrl } from '@/api/chat';
import { listGroupMessages } from '@/api/messages';
import { useLang } from '@/hooks/useLang';
import { formatDate } from '@/lib/dateUtils';
import { MediaLightbox } from '@/components/events/MediaLightbox';
import { EmptyState } from '@/components/ui/empty-state';

/**
 * "צפייה בקבלות": every receipt uploaded in the trip —
 * receipts attached to expenses, and receipt images sent in the group chat.
 */
export function ReceiptsGallery({ event, expenses, participantsById }) {
  const { lang } = useLang();
  const he = lang === 'he';
  const [chatMessages, setChatMessages] = useState([]);
  const [openIndex, setOpenIndex] = useState(null);

  useEffect(() => {
    let active = true;
    listGroupMessages(event.id)
      .then((data) => active && setChatMessages(data ?? []))
      .catch(() => {});
    return () => {
      active = false;
    };
  }, [event.id]);

  const items = useMemo(() => {
    const fromExpenses = (expenses ?? [])
      .filter((e) => e.receipt_url)
      .map((e) => ({
        id: `expense-${e.id}`,
        url: e.receipt_url,
        type: 'image',
        title: e.description,
        subtitle: `${e.amount.toLocaleString(he ? 'he-IL' : 'en-US', { style: 'currency', currency: e.currency })} · ${formatDate(e.date, lang)}`,
        uploaded_at: e.created_at,
        uploaded_by_participant_id: e.paid_by?.[0]?.participant_id,
      }));
    const fromChat = chatMessages
      .filter((m) => !m.deleted_at && m.media_url && isImageUrl(m.media_url, m.media_meta?.type))
      .map((m) => ({
        id: `chat-${m.id}`,
        url: m.media_url,
        type: 'image',
        title: m.content || (he ? 'נשלח בצ׳אט' : 'Sent in chat'),
        subtitle: participantsById[m.from_participant_id]?.name ?? '',
        uploaded_at: m.created_at,
        uploaded_by_participant_id: m.from_participant_id,
      }));
    return [...fromExpenses, ...fromChat];
  }, [expenses, chatMessages, participantsById, he, lang]);

  if (items.length === 0) {
    return (
      <EmptyState
        icon="🧾"
        title={he ? 'עוד לא הועלו קבלות' : 'No receipts yet'}
        subtitle={he ? 'קבלות שמצרפים להוצאות או שולחים בצ׳אט יופיעו כאן' : 'Receipts attached to expenses or sent in the chat will show up here'}
      />
    );
  }

  return (
    <>
      <div className="grid grid-cols-2 gap-3 sm:grid-cols-3 lg:grid-cols-4">
        {items.map((item, i) => (
          <button
            key={item.id}
            type="button"
            onClick={() => setOpenIndex(i)}
            className="overflow-hidden rounded-2xl border border-border bg-card text-start transition-shadow hover:shadow-md"
          >
            <div className="aspect-[3/4] bg-muted">
              <img src={item.url} alt={item.title} loading="lazy" className="h-full w-full object-cover" />
            </div>
            <div className="p-2">
              <p className="truncate text-sm font-medium text-card-foreground">{item.title}</p>
              {item.subtitle && <p className="truncate text-xs text-muted-foreground">{item.subtitle}</p>}
            </div>
          </button>
        ))}
      </div>

      {openIndex !== null && items[openIndex] && (
        <MediaLightbox
          items={items}
          index={openIndex}
          onIndexChange={setOpenIndex}
          onClose={() => setOpenIndex(null)}
          onDownload={(item) => window.open(item.url, '_blank', 'noopener,noreferrer')}
          participantsById={participantsById}
          canManage={false}
        />
      )}
    </>
  );
}
