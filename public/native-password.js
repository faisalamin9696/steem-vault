// Isolated password window. The main wallet webview never sees this input.
const invoke = window.__TAURI_INTERNALS__.invoke;

const titleEl = document.getElementById("title");
const messageEl = document.getElementById("message");
const form = document.getElementById("form");
const currentGroup = document.getElementById("current-group");
const currentEl = document.getElementById("current");
const passwordLabel = document.getElementById("password-label");
const passwordEl = document.getElementById("password");
const confirmEl = document.getElementById("confirm");
const confirmGroup = document.getElementById("confirm-group");
const hintEl = document.getElementById("hint");
const errorEl = document.getElementById("error");
const submitEl = document.getElementById("submit");
const cancelEl = document.getElementById("cancel");

let mode = "confirm";

function showError(message) {
  errorEl.textContent = message;
  errorEl.hidden = !message;
}

async function init() {
  try {
    const context = await invoke("native_password_context");
    mode = context.mode || "confirm";
    titleEl.textContent = context.title || "Confirm master password";
    messageEl.textContent = context.message || "";

    if (mode === "setup" || mode === "change") {
      passwordLabel.textContent = "New master password";
      passwordEl.autocomplete = "new-password";
      confirmGroup.hidden = false;
      confirmEl.required = true;
      hintEl.hidden = false;
      submitEl.textContent = mode === "setup" ? "Create" : "Change password";
    }
    if (mode === "change") {
      currentGroup.hidden = false;
      currentEl.required = true;
    }
  } catch (error) {
    showError("Unable to open the secure password window.");
    submitEl.disabled = true;
  }
  (mode === "change" ? currentEl : passwordEl).focus();
}

form.addEventListener("submit", async (event) => {
  event.preventDefault();
  showError("");
  const password = passwordEl.value;
  const current = currentEl.value;
  if (mode === "change" && !current) {
    showError("Enter your current master password.");
    currentEl.focus();
    return;
  }
  if (!password) {
    showError(mode === "confirm" ? "Enter your master password." : "Enter a new master password.");
    passwordEl.focus();
    return;
  }
  if ((mode === "setup" || mode === "change") && password !== confirmEl.value) {
    showError("Passwords do not match.");
    confirmEl.focus();
    return;
  }
  submitEl.disabled = true;
  try {
    await invoke("native_password_respond", {
      password,
      confirm: mode === "setup" || mode === "change" ? confirmEl.value : null,
      current: mode === "change" ? current : null,
    });
  } catch (error) {
    submitEl.disabled = false;
    showError(String(error));
  }
});

cancelEl.addEventListener("click", () => {
  void invoke("native_password_cancel");
});

void init();
