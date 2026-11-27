import { initializeApp, getApps } from 'firebase/app';
import {
  getAuth,
  connectAuthEmulator,
  signInAnonymously,
  onAuthStateChanged,
  GoogleAuthProvider,
  linkWithPopup,
  signInWithPopup,
  signOut
} from 'firebase/auth';
import {
  getFirestore,
  connectFirestoreEmulator,
  doc,
  getDoc,
  setDoc,
  serverTimestamp
} from 'firebase/firestore';

const firebaseConfig = {
  apiKey: import.meta.env?.VITE_FIREBASE_API_KEY || 'demo-api-key',
  authDomain: import.meta.env?.VITE_FIREBASE_AUTH_DOMAIN || 'demo-project.firebaseapp.com',
  projectId: import.meta.env?.VITE_FIREBASE_PROJECT_ID || 'demo-agent-offline-cluster',
  appId: import.meta.env?.VITE_FIREBASE_APP_ID || '1:000000000000:web:000000000000'
};

const app = getApps().length === 0 ? initializeApp(firebaseConfig) : getApps()[0];
export const auth = getAuth(app);
export const db = getFirestore(app);

let emulatorsConnected = false;
if (import.meta.env?.DEV && !emulatorsConnected) {
  emulatorsConnected = true;
  try {
    connectAuthEmulator(auth, 'http://127.0.0.1:9099', { disableWarnings: true });
    connectFirestoreEmulator(db, '127.0.0.1', 8080);
  } catch (_e) {
    // Emulators already bound
  }
}

export async function ensureAuthenticatedUser() {
  if (auth.currentUser) return auth.currentUser;
  return new Promise((resolve, reject) => {
    const unsub = onAuthStateChanged(
      auth,
      async (user) => {
        unsub();
        if (user) {
          resolve(user);
        } else if (!import.meta.env?.DEV) {
          // В продакшене анонимного входа нет: пользователь входит через Google
          resolve(null);
        } else {
          try {
            const cred = await signInAnonymously(auth);
            resolve(cred.user);
          } catch (err) {
            reject(err);
          }
        }
      },
      reject
    );
  });
}

export async function signInWithGoogleAccount() {
  const provider = new GoogleAuthProvider();
  provider.setCustomParameters({ prompt: 'select_account' });
  const current = auth.currentUser;

  if (current && current.isAnonymous) {
    try {
      const linked = await linkWithPopup(current, provider);
      return linked.user;
    } catch (err) {
      if (
        err?.code === 'auth/credential-already-in-use' ||
        err?.code === 'auth/email-already-in-use' ||
        err?.code === 'auth/provider-already-linked'
      ) {
        const res = await signInWithPopup(auth, provider);
        return res.user;
      }
      throw err;
    }
  }

  const res = await signInWithPopup(auth, provider);
  return res.user;
}

export async function signOutToAnonymous() {
  await signOut(auth);
  if (!import.meta.env?.DEV) return null;
  const cred = await signInAnonymously(auth);
  return cred.user;
}

export async function syncBrowserTimeZone() {
  try {
    const uid = auth.currentUser?.uid;
    if (!uid) return null;
    const convRef = doc(db, 'agent_conversations', uid);
    const snap = await getDoc(convRef);
    if (snap.exists() && snap.data()?.timeZone) {
      return { ok: true, timeZone: snap.data().timeZone, updated: false };
    }
    const tz = Intl.DateTimeFormat().resolvedOptions().timeZone || 'Europe/Moscow';
    await setDoc(convRef, {
      timeZone: tz,
      dailyTokenLimit: 100000,
      createdAt: serverTimestamp()
    });
    return { ok: true, timeZone: tz, updated: true };
  } catch (_err) {
    return null;
  }
}