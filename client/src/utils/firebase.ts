import { initializeApp } from 'firebase/app';
import { getAuth, connectAuthEmulator } from 'firebase/auth';
import { getFirestore } from 'firebase/firestore';
import { getStorage, connectStorageEmulator } from 'firebase/storage';
import { initializeAppCheck, ReCaptchaEnterpriseProvider } from 'firebase/app-check';

const firebaseConfig = {
  apiKey: import.meta.env.VITE_FIREBASE_API_KEY,
  authDomain: import.meta.env.VITE_FIREBASE_AUTH_DOMAIN,
  projectId: import.meta.env.VITE_FIREBASE_PROJECT_ID,
  storageBucket: import.meta.env.VITE_FIREBASE_STORAGE_BUCKET,
  messagingSenderId: import.meta.env.VITE_FIREBASE_MESSAGING_SENDER_ID,
  appId: import.meta.env.VITE_FIREBASE_APP_ID
};

if (!import.meta.env.VITE_FIREBASE_STORAGE_BUCKET) {
  console.warn('WARNING: VITE_FIREBASE_STORAGE_BUCKET is not configured. Video uploads to Firebase Storage will fail.');
}

const app = initializeApp(firebaseConfig);
export const auth = getAuth(app);
export const db = getFirestore(app);
export const storage = getStorage(app);

// Local testing only: VITE_FIREBASE_EMULATOR_HOST=127.0.0.1 points Auth (9099)
// and Storage (9199) at emulators. Any non-loopback value is ignored, so a
// build can never be pointed at someone else's server.
const emulatorHost = import.meta.env.VITE_FIREBASE_EMULATOR_HOST;
if (emulatorHost === '127.0.0.1' || emulatorHost === 'localhost') {
  connectAuthEmulator(auth, `http://${emulatorHost}:9099`, { disableWarnings: true });
  connectStorageEmulator(storage, emulatorHost, 9199);
}

const recaptchaKey = import.meta.env.VITE_RECAPTCHA_KEY;

if (typeof window !== 'undefined' && recaptchaKey && recaptchaKey !== 'fake-key-for-dev') {
  try {
    initializeAppCheck(app, {
      provider: new ReCaptchaEnterpriseProvider(recaptchaKey),
      isTokenAutoRefreshEnabled: true
    });
  } catch (err) {
    // AppCheck must never break auth/storage in production (e.g. key not
    // registered for the deployed domain). Log and continue without it.
    console.warn('AppCheck initialization skipped:', err instanceof Error ? err.message : err);
  }
}
