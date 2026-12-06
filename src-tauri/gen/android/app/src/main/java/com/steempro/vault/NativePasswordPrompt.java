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
 * Native Android master-password dialog.
 *
 * The dialog runs entirely in the Android UI process; the password is never
 * handed to the WebView. The result is delivered straight to Rust through the
 * JNI callback, which builds and zeroizes the vault key there.
 */
@Keep
public final class NativePasswordPrompt {
    static {
        System.loadLibrary("steem_vault_lib");
    }

    private NativePasswordPrompt() {}

    @Keep
    public static void show(
            Activity activity,
            String title,
            String message,
            boolean needCurrent,
            boolean needConfirm,
            long requestId) {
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

            EditText current = needCurrent
                    ? addField(activity, layout, "Current master password")
                    : null;
            EditText password = addField(
                    activity, layout,
                    needConfirm ? "New master password" : "Master password");
            EditText confirm = needConfirm
                    ? addField(activity, layout, "Confirm new password")
                    : null;

            AlertDialog dialog = new AlertDialog.Builder(activity)
                    .setTitle(title)
                    .setMessage(message)
                    .setView(layout)
                    .setPositiveButton("Confirm", (DialogInterface d, int which) -> {
                        String value = password.getText().toString();
                        String repeated = confirm == null ? "" : confirm.getText().toString();
                        String currentValue = current == null ? "" : current.getText().toString();
                        nativeOnResult(requestId, value, repeated, currentValue);
                    })
                    .setNegativeButton("Cancel", (DialogInterface d, int which) ->
                            nativeOnResult(requestId, "", "", ""))
                    .setOnCancelListener(d -> nativeOnResult(requestId, "", "", ""))
                    .create();

            dialog.setCanceledOnTouchOutside(false);
            dialog.show();
            if (dialog.getWindow() != null) {
                dialog.getWindow().setSoftInputMode(
                        WindowManager.LayoutParams.SOFT_INPUT_STATE_ALWAYS_VISIBLE);
            }
            (needCurrent ? current : password).requestFocus();
        });
    }

    private static EditText addField(Activity activity, LinearLayout layout, String hint) {
        EditText field = new EditText(activity);
        field.setHint(hint);
        field.setSingleLine(true);
        // The password must never be written to the activity's saved state or
        // offered to autofill providers.
        field.setSaveEnabled(false);
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) {
            field.setImportantForAutofill(View.IMPORTANT_FOR_AUTOFILL_NO_EXCLUDE_DESCENDANTS);
        }
        field.setInputType(
                InputType.TYPE_CLASS_TEXT | InputType.TYPE_TEXT_VARIATION_PASSWORD);
        LinearLayout.LayoutParams params = new LinearLayout.LayoutParams(
                ViewGroup.LayoutParams.MATCH_PARENT,
                ViewGroup.LayoutParams.WRAP_CONTENT);
        layout.addView(field, params);
        return field;
    }

    private static native void nativeOnResult(
            long requestId, String password, String confirm, String current);
}
