// Test helper: the store's own worker, refusing access handles to every file of one pool as if another context held
// them, so an open of a store in that pool fails while acquiring its files. A real holder would also keep the files
// from being deleted; here nothing stays locked once the acquisition has failed. The test names the worker after the
// pool's directory.
import './worker.js';

const poolDirectory = self.name;
const createSyncAccessHandle = FileSystemFileHandle.prototype.createSyncAccessHandle;

FileSystemFileHandle.prototype.createSyncAccessHandle = async function (this: FileSystemFileHandle) {
  const path = await (await navigator.storage.getDirectory()).resolve(this);
  if (path?.[0] === poolDirectory) {
    throw new DOMException(
      'Access Handles cannot be created if there is another open Access Handle or Writable stream associated with the same file.',
      'NoModificationAllowedError',
    );
  }
  return createSyncAccessHandle.call(this);
};
