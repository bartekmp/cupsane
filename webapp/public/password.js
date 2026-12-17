// Password prompt for protected PDFs (<dialog id="password-dialog"> in index.html).

const PASSWORD_CODES = ['password_required', 'password_wrong'];

// Uploads one file; while the server asks for a password, prompts for it and retries.
// askPassword(wasWrong) resolves to the password, or null when the user skips.
// Skipping rethrows the last server error, so the file ends up as an ordinary failed upload.
export async function uploadWithPassword(upload, askPassword) {
  let password;
  for (;;) {
    try {
      return await upload(password);
    } catch (err) {
      if (!PASSWORD_CODES.includes(err.code)) {
        throw err;
      }
      password = await askPassword(err.code === 'password_wrong');
      if (password === null) {
        throw err;
      }
    }
  }
}

// Resolves to the typed password, or null on Skip, Esc or backdrop close.
export function promptPassword(filename, wasWrong) {
  const dialog = document.getElementById('password-dialog');
  const input = document.getElementById('password-input');
  document.getElementById('password-file').textContent = filename;
  document.getElementById('password-error').hidden = !wasWrong;
  input.value = '';

  // Skip is not a submit button, so Enter in the input submits OK.
  document.getElementById('password-skip').onclick = () => dialog.close();

  dialog.returnValue = '';
  dialog.showModal();
  input.focus();
  return new Promise((resolve) => {
    dialog.addEventListener('close', () => {
      const password = dialog.returnValue === 'ok' ? input.value : null;
      input.value = '';
      resolve(password);
    }, { once: true });
  });
}
