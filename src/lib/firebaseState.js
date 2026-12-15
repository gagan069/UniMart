let firebaseLoaded = false;

export function hasFirebaseLoaded() {
  return firebaseLoaded;
}

export function markFirebaseLoaded() {
  firebaseLoaded = true;
}
