package app.pinggg.chat;

import android.os.Bundle;
import androidx.activity.EdgeToEdge;
import androidx.core.splashscreen.SplashScreen;
import com.getcapacitor.BridgeActivity;

/** The app is one WebView showing the packed pages; PhonePlugin adds what a page can't do. */
public class MainActivity extends BridgeActivity {

    @Override
    public void onCreate(Bundle savedInstanceState) {
        SplashScreen.installSplashScreen(this);
        EdgeToEdge.enable(this);
        registerPlugin(PhonePlugin.class);
        super.onCreate(savedInstanceState);
    }
}
