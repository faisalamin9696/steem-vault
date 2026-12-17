package com.steempro.vault

import android.content.res.Configuration
import android.graphics.Color
import android.os.Bundle
import android.view.View
import androidx.activity.SystemBarStyle
import androidx.activity.enableEdgeToEdge
import androidx.core.graphics.Insets
import androidx.core.view.ViewCompat
import androidx.core.view.WindowInsetsCompat

class MainActivity : TauriActivity() {
  override fun onCreate(savedInstanceState: Bundle?) {
    val nightMode =
      (resources.configuration.uiMode and Configuration.UI_MODE_NIGHT_MASK) ==
        Configuration.UI_MODE_NIGHT_YES
    // Keep the status/navigation bar strips aligned with the app's surface. The
    // WebView paints its own background, so the window background is only ever
    // visible inside the insets handled below.
    val barColor = if (nightMode) Color.parseColor("#0a0e17") else Color.parseColor("#f4f6fb")

    enableEdgeToEdge(
      statusBarStyle = SystemBarStyle.auto(Color.TRANSPARENT, Color.TRANSPARENT) { nightMode },
      navigationBarStyle = SystemBarStyle.auto(Color.TRANSPARENT, Color.TRANSPARENT) { nightMode },
    )
    super.onCreate(savedInstanceState)
    PlatformFactor.registerScreenOff(this)

    // Android WebView reports `env(safe-area-inset-*)` as 0px, so the system
    // bars would overlap the web UI. Pad the native content container instead
    // and zero the handled insets so the WebView never double-pads.
    val content = findViewById<View>(android.R.id.content)
    content.setBackgroundColor(barColor)
    ViewCompat.setOnApplyWindowInsetsListener(content) { view, windowInsets ->
      val types = WindowInsetsCompat.Type.systemBars() or WindowInsetsCompat.Type.displayCutout()
      val bars = windowInsets.getInsets(types)
      view.setPadding(bars.left, bars.top, bars.right, bars.bottom)
      WindowInsetsCompat.Builder(windowInsets)
        .setInsets(types, Insets.NONE)
        .build()
    }
  }
}
