import { cn } from '@/lib/utils';

/** The app's round logo (same artwork as the launcher icon and the entrance animation). */
export function Logo({ className }) {
  return <img src="/icons/icon-192.png" alt="" aria-hidden="true" draggable="false" className={cn('h-9 w-9 shrink-0 rounded-full', className)} />;
}
