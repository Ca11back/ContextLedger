import { createContext, type ReactNode, useState } from 'react';
import type { OverviewSearch } from '../client/activity-overview';

// Keep navigation details in this tab only. Filters themselves live in /activity's URL.
export interface ActivityVisit {
  search: OverviewSearch;
  conversation: number;
  top: number;
  left: number;
}
export const ActivityReturn = createContext<{
  visit?: ActivityVisit;
  remember: (visit?: ActivityVisit) => void;
}>({ remember: () => {} });
export function ActivityReturnProvider({ children }: { children: ReactNode }) {
  const [visit, remember] = useState<ActivityVisit>();
  return <ActivityReturn.Provider value={{ visit, remember }}>{children}</ActivityReturn.Provider>;
}
