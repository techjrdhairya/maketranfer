// Best-effort Firestore mirror used by the device features. Memory is the source of truth while the server runs;
// Firestore only restores state after Render restarts. Every call swallows errors (rules not deployed, quota, offline).
import { collection, doc, setDoc, getDoc, deleteDoc, getDocs } from 'firebase/firestore';
import { getFirestoreDB, isQuotaExhausted, removeUndefinedFields } from './firebase.js';

export async function mirrorSet(col: string, id: string, data: any) {
  try {
    const db = getFirestoreDB();
    if (!db || isQuotaExhausted()) return;
    await setDoc(doc(db, col, id), removeUndefinedFields(data));
  } catch {
    /* rules not deployed / quota: ignore */
  }
}

export async function mirrorDelete(col: string, id: string) {
  try {
    const db = getFirestoreDB();
    if (!db || isQuotaExhausted()) return;
    await deleteDoc(doc(db, col, id));
  } catch {}
}

export async function mirrorLoad(col: string): Promise<any[]> {
  try {
    const db = getFirestoreDB();
    if (!db || isQuotaExhausted()) return [];
    const snap = await getDocs(collection(db, col));
    return snap.docs.map((d) => d.data());
  } catch {
    return [];
  }
}

export async function mirrorGet(col: string, id: string): Promise<any | null> {
  try {
    const db = getFirestoreDB();
    if (!db || isQuotaExhausted()) return null;
    const snap = await getDoc(doc(db, col, id));
    return snap.exists() ? snap.data() : null;
  } catch {
    return null;
  }
}
