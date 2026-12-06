// Isolated key window. The main wallet webview never sees this input.
const invoke = window.__TAURI_INTERNALS__.invoke;

const titleEl = document.getElementById("title");
const messageEl = document.getElementById("message");
const form = document.getElementById("form");
const accountEl = document.getElementById("account");
const keysEl = document.getElementById("keys");
const showEl = document.getElementById("show");
const errorEl = document.getElementById("error");
const submitEl = document.getElementById("submit");
const cancelEl = document.getElementById("cancel");

function showError(message) {
  errorEl.textContent = message;
  errorEl.hidden = !message;
}

async function init() {
  try {
    const context = await invoke("native_keys_context");
    titleEl.textContent = context.title || "Paste private keys";
    messageEl.textContent = context.message || "";
    accountEl.value = context.account || "";
  } catch (error) {
    showError("Unable to open the secure key window.");
    submitEl.disabled = true;
  }
  (accountEl.value ? keysEl : accountEl).focus();
}

showEl.addEventListener("change", () => {
  keysEl.classList.toggle("masked", !showEl.checked);
});

form.addEventListener("submit", async (event) => {
  event.preventDefault();
  showError("");
  const account = accountEl.value.trim();
  const keys = keysEl.value.trim();
  if (!account) {
    showError("Enter your Steem account name.");
    accountEl.focus();
    return;
  }
  if (!keys) {
    showError("Paste at least one private key.");
    keysEl.focus();
    return;
  }
  submitEl.disabled = true;
  try {
    await invoke("native_keys_respond", { account, keys });
  } catch (error) {
    submitEl.disabled = false;
    showError(String(error));
  }
});

cancelEl.addEventListener("click", () => {
  void invoke("native_keys_cancel");
});

void init();
