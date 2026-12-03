import KeyGate from '@/components/KeyGate';
import Profile from '@/components/Profile';
import { getCurrentUser } from '@/lib/key';

// /profile — the reader's own posts + bio + avatar (issue #67). Behind the
// key gate; the current bio/avatar are read server-side and passed down as
// initial props (the page re-reads the DB on every load, so edits made on
// any device are reflected after a refresh).
export default async function ProfilePage() {
  const user = await getCurrentUser();

  return (
    <KeyGate withKeyBar={false}>
      {user && (
        <Profile initialBio={user.bio ?? ''} hasAvatar={!!user.image} />
      )}
    </KeyGate>
  );
}
