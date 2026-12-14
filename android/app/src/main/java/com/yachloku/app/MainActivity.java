package com.yachloku.app;

import android.os.Bundle;
import androidx.core.splashscreen.SplashScreen;
import com.getcapacitor.BridgeActivity;

public class MainActivity extends BridgeActivity {
    @Override
    protected void onCreate(Bundle savedInstanceState) {
        // Shows the branded launch screen (styles.xml AppTheme.NoActionBarLaunch) on every Android version.
        SplashScreen.installSplashScreen(this);
        super.onCreate(savedInstanceState);
    }
}
