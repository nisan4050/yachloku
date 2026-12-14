import { cn } from '@/lib/utils';

/** The app's logo mark (same artwork as the launcher icon and the entrance animation). */
export function Logo({ className }) {
  return <img src="/icons/icon-192.png" alt="" aria-hidden="true" draggable="false" className={cn('h-8 w-8 shrink-0 rounded-[22%]', className)} />;
}
