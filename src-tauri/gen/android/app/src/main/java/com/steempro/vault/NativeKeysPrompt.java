package com.steempro.vault;

import android.app.Activity;
import android.app.AlertDialog;
import android.content.DialogInterface;
import android.os.Build;
import android.text.InputType;
import android.util.TypedValue;
import android.view.View;
import android.view.ViewGroup;
import android.view.WindowManager;
import android.widget.EditText;
import android.widget.LinearLayout;

import androidx.annotation.Keep;

/**
 * Native Android private-key dialog.
 *
 * The keys are typed or pasted into an AlertDialog owned by the Activity and
 * handed straight to Rust through the JNI callback. The wallet WebView never
 * receives them, and the dialog is marked secure so it cannot be captured in a
 * screenshot or the recent-apps preview.
 */
@Keep
public final class NativeKeysPrompt {
    static {
        System.loadLibrary("steem_vault_lib");
    }

    private NativeKeysPrompt() {}

    @Keep
    public static void show(Activity activity, String account, long requestId) {
        activity.runOnUiThread(() -> {
            LinearLayout layout = new LinearLayout(activity);
            layout.setOrientation(LinearLayout.VERTICAL);
            int horizontal = (int) TypedValue.applyDimension(
                    TypedValue.COMPLEX_UNIT_DIP, 24,
                    activity.getResources().getDisplayMetrics());
            int vertical = (int) TypedValue.applyDimension(
                    TypedValue.COMPLEX_UNIT_DIP, 12,
                    activity.getResources().getDisplayMetrics());
            layout.setPadding(horizontal, vertical, horizontal, 0);

            EditText accountField = addField(activity, layout, "Steem account name", false);
            accountField.setText(account);

            EditText keysField = addField(activity, layout, "Private keys (WIF), one per line", true);
            keysField.setMinLines(4);
            keysField.setGravity(android.view.Gravity.TOP | android.view.Gravity.START);

            AlertDialog dialog = new AlertDialog.Builder(activity)
                    .setTitle("Paste private keys")
                    .setMessage(
                            "Posting, active, owner and memo keys are detected automatically. "
                                    + "Keys are stored encrypted by Rust and never shown again.")
                    .setView(layout)
                    .setPositiveButton("Save keys", (DialogInterface d, int which) -> {
                        String accountValue = accountField.getText().toString().trim();
                        String keysValue = keysField.getText().toString();
                        accountField.setText("");
                        keysField.setText("");
                        nativeOnResult(requestId, accountValue, keysValue);
                    })
                    .setNegativeButton("Cancel", (DialogInterface d, int which) ->
                            nativeOnResult(requestId, "", ""))
                    .setOnCancelListener(d -> nativeOnResult(requestId, "", ""))
                    .create();

            dialog.setCanceledOnTouchOutside(false);
            dialog.show();
            if (dialog.getWindow() != null) {
                dialog.getWindow().addFlags(WindowManager.LayoutParams.FLAG_SECURE);
                dialog.getWindow().setSoftInputMode(
                        WindowManager.LayoutParams.SOFT_INPUT_ADJUST_RESIZE);
            }
            (account.isEmpty() ? accountField : keysField).requestFocus();
        });
    }

    private static EditText addField(
            Activity activity, LinearLayout layout, String hint, boolean secret) {
        EditText field = new EditText(activity);
        field.setHint(hint);
        field.setSingleLine(!secret);
        // The keys must never be written to the activity's saved state or
        // offered to autofill providers.
        field.setSaveEnabled(false);
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) {
            field.setImportantForAutofill(View.IMPORTANT_FOR_AUTOFILL_NO_EXCLUDE_DESCENDANTS);
        }
        int inputType = InputType.TYPE_CLASS_TEXT | InputType.TYPE_TEXT_FLAG_NO_SUGGESTIONS;
        if (secret) {
            inputType |= InputType.TYPE_TEXT_VARIATION_PASSWORD
                    | InputType.TYPE_TEXT_FLAG_MULTI_LINE;
        }
        field.setInputType(inputType);
        LinearLayout.LayoutParams params = new LinearLayout.LayoutParams(
                ViewGroup.LayoutParams.MATCH_PARENT,
                ViewGroup.LayoutParams.WRAP_CONTENT);
        layout.addView(field, params);
        return field;
    }

    private static native void nativeOnResult(
            long requestId, String account, String keys);
}
