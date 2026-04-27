import { redirect } from 'next/navigation';

// /activity used to render a mixed list of PolicyAgent + ComplyAgent runs,
// which blurred the boundary between the two agents. Each agent now has its
// own dedicated activity page; redirect any direct hits on /activity to the
// hub so the two agents stay properly separated.
export default function ActivityRedirect() {
  redirect('/');
}
