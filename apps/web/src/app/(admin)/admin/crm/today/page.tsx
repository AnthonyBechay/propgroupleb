import { CrmScreen } from '../CrmScreen'

/** Today: what is booked and due — viewings, meetings, follow-ups, feedback to chase. */
export default function TodayPage() {
  return <CrmScreen mode="pipeline" initialView="today" />
}
