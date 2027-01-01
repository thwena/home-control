// Shared, non-blocking confirmation dialog for dashboard and editor.
let active = false;

export function confirmAction(message, { title = 'Confirm action', confirmLabel = 'Confirm' } = {}) {
  if (active) return Promise.resolve(false);
  active = true;
  const dialog = document.createElement('dialog');
  dialog.className = 'confirm-dialog';
  dialog.setAttribute('aria-labelledby', 'confirm-title');
  dialog.setAttribute('aria-describedby', 'confirm-message');
  const heading = document.createElement('h2');
  heading.id = 'confirm-title';
  heading.textContent = title;
  const detail = document.createElement('p');
  detail.id = 'confirm-message';
  detail.textContent = message;
  const form = document.createElement('form');
  form.method = 'dialog';
  form.className = 'buttons';
  const cancel = document.createElement('button');
  cancel.value = 'cancel';
  cancel.textContent = 'Cancel';
  cancel.className = 'secondary';
  cancel.autofocus = true;
  const confirm = document.createElement('button');
  confirm.value = 'confirm';
  confirm.textContent = confirmLabel;
  form.append(cancel, confirm);
  dialog.append(heading, detail, form);
  document.body.append(dialog);
  return new Promise(resolve => {
    dialog.addEventListener('close', () => {
      const accepted = dialog.returnValue === 'confirm';
      dialog.remove();
      active = false;
      resolve(accepted);
    }, { once: true });
    // Escape always cancels, never performs the action.
    dialog.addEventListener('cancel', event => {
      event.preventDefault();
      dialog.close('cancel');
    });
    dialog.showModal();
  });
}
