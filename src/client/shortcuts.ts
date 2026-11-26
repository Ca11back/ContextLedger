/** True while a native modal owns the keyboard; reading and global shortcuts stand down. */
export function modalOpen(): boolean {
  return typeof document !== 'undefined' && document.querySelector('dialog:modal') !== null;
}
