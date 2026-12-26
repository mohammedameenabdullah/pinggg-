package app.pinggg.chat;

import android.app.Activity;
import android.content.ActivityNotFoundException;
import android.content.ContentResolver;
import android.content.ContentValues;
import android.content.Context;
import android.content.Intent;
import android.content.SharedPreferences;
import android.net.Uri;
import android.os.Build;
import android.os.Environment;
import android.provider.DocumentsContract;
import android.provider.MediaStore;
import android.util.AtomicFile;
import android.util.Base64;
import android.widget.Toast;
import androidx.activity.result.ActivityResult;
import com.getcapacitor.JSObject;
import com.getcapacitor.Logger;
import com.getcapacitor.Plugin;
import com.getcapacitor.PluginCall;
import com.getcapacitor.PluginMethod;
import com.getcapacitor.annotation.ActivityCallback;
import com.getcapacitor.annotation.CapacitorPlugin;
import java.io.ByteArrayOutputStream;
import java.io.File;
import java.io.FileNotFoundException;
import java.io.FileOutputStream;
import java.io.IOException;
import java.io.InputStream;
import java.io.OutputStream;
import java.util.Map;
import java.util.concurrent.ConcurrentHashMap;

/**
 * The phone's storage, for the pages (android/src/phone.ts). Backups arrive
 * already encrypted, and are kept in two places:
 *
 * - The app's own files. An uninstall deletes these, unless the user chooses to
 *   keep the app's data, but Android's own backup (to the user's Google account)
 *   copies this one file, and puts it back when the app is installed again.
 * - Documents/pinggg, which an uninstall leaves alone. The file no longer counts
 *   as ours afterwards: Android hides it until the user picks it. From then on
 *   we may write to it again, so there's still only one.
 */
@CapacitorPlugin(name = "Phone")
public class PhonePlugin extends Plugin {

    private static final String BACKUP_FOLDER = Environment.DIRECTORY_DOCUMENTS + "/pinggg";
    private static final String BACKUP_NAME = "pinggg chats.backup";
    private static final String BACKUP_URI = "backupUri";
    private static final int MAX_BACKUP_BYTES = 64 * 1024 * 1024;

    /** Files being saved to Downloads, by their MediaStore URI. */
    private final Map<String, OutputStream> saving = new ConcurrentHashMap<>();

    @PluginMethod
    public void info(PluginCall call) {
        String make = Build.BRAND.isEmpty() ? "" : Build.BRAND.substring(0, 1).toUpperCase() + Build.BRAND.substring(1);
        boolean named = Build.MODEL.toLowerCase().startsWith(make.toLowerCase());
        call.resolve(new JSObject().put("name", named ? Build.MODEL : make + " " + Build.MODEL));
    }

    // ---- Backups ----------------------------------------------------------------------------

    private AtomicFile ownBackup() {
        File folder = new File(getContext().getFilesDir(), "backup");
        folder.mkdirs();
        return new AtomicFile(new File(folder, "chats.backup"));
    }

    private SharedPreferences preferences() {
        return getContext().getSharedPreferences("phone", Context.MODE_PRIVATE);
    }

    @PluginMethod
    public void writeBackup(PluginCall call) {
        byte[] data = Base64.decode(call.getString("data", ""), Base64.DEFAULT);
        AtomicFile own = ownBackup();
        FileOutputStream out = null;
        try {
            out = own.startWrite();
            out.write(data);
            own.finishWrite(out);
        } catch (IOException error) {
            own.failWrite(out);
            call.reject("the backup wasn't written", error);
            return;
        }
        try {
            writeShared(data);
        } catch (IOException | RuntimeException error) {
            Logger.error("Phone", "no copy of the backup in Documents", error); // the app's own copy is there
        }
        call.resolve();
    }

    private void writeShared(byte[] data) throws IOException {
        ContentResolver resolver = getContext().getContentResolver();
        String known = preferences().getString(BACKUP_URI, null);
        if (known != null) {
            try (OutputStream out = resolver.openOutputStream(Uri.parse(known), "wt")) {
                out.write(data);
                return;
            } catch (FileNotFoundException | SecurityException | IllegalArgumentException gone) {
                // The user deleted it, or it belongs to an earlier install: start another.
            }
        }
        ContentValues values = new ContentValues();
        values.put(MediaStore.MediaColumns.DISPLAY_NAME, BACKUP_NAME);
        values.put(MediaStore.MediaColumns.MIME_TYPE, "application/octet-stream");
        values.put(MediaStore.MediaColumns.RELATIVE_PATH, BACKUP_FOLDER);
        Uri created = resolver.insert(MediaStore.Files.getContentUri(MediaStore.VOLUME_EXTERNAL_PRIMARY), values);
        if (created == null) throw new IOException("no place in Documents");
        try (OutputStream out = resolver.openOutputStream(created, "wt")) {
            out.write(data);
        }
        preferences().edit().putString(BACKUP_URI, created.toString()).apply();
    }

    /** Keeps the backup in the file the user picked, instead of starting a second one beside it. */
    @PluginMethod
    public void adoptBackup(PluginCall call) {
        Uri picked = Uri.parse(call.getString("id", ""));
        boolean inOurFolder =
            "com.android.externalstorage.documents".equals(picked.getAuthority()) &&
            DocumentsContract.getDocumentId(picked).startsWith("primary:" + BACKUP_FOLDER + "/");
        if (inOurFolder) {
            try {
                ContentResolver resolver = getContext().getContentResolver();
                resolver.takePersistableUriPermission(picked, Intent.FLAG_GRANT_READ_URI_PERMISSION | Intent.FLAG_GRANT_WRITE_URI_PERMISSION);
                preferences().edit().putString(BACKUP_URI, picked.toString()).apply();
            } catch (SecurityException refused) {
                Logger.error("Phone", "can't write to the picked backup", refused); // the next one starts a new file
            }
        }
        call.resolve();
    }

    @PluginMethod
    public void readBackup(PluginCall call) {
        try {
            byte[] data = ownBackup().readFully();
            call.resolve(new JSObject().put("data", Base64.encodeToString(data, Base64.NO_WRAP)));
        } catch (FileNotFoundException none) {
            call.resolve();
        } catch (IOException error) {
            call.reject("the backup can't be read", error);
        }
    }

    @PluginMethod
    public void pickBackup(PluginCall call) {
        Intent intent = new Intent(Intent.ACTION_OPEN_DOCUMENT)
            .addCategory(Intent.CATEGORY_OPENABLE)
            .setType("*/*")
            .addFlags(Intent.FLAG_GRANT_READ_URI_PERMISSION | Intent.FLAG_GRANT_WRITE_URI_PERMISSION | Intent.FLAG_GRANT_PERSISTABLE_URI_PERMISSION)
            .putExtra(
                DocumentsContract.EXTRA_INITIAL_URI,
                DocumentsContract.buildDocumentUri("com.android.externalstorage.documents", "primary:" + BACKUP_FOLDER)
            );
        startActivityForResult(call, intent, "backupPicked");
    }

    @ActivityCallback
    private void backupPicked(PluginCall call, ActivityResult result) {
        if (call == null) return;
        Uri uri = result.getResultCode() == Activity.RESULT_OK && result.getData() != null ? result.getData().getData() : null;
        if (uri == null) {
            call.resolve();
            return;
        }
        // The callback is on the main thread, and the file may come from a slow provider.
        getBridge().execute(() -> {
            try (InputStream in = getContext().getContentResolver().openInputStream(uri)) {
                ByteArrayOutputStream data = new ByteArrayOutputStream();
                byte[] buffer = new byte[64 * 1024];
                int count;
                while ((count = in.read(buffer)) > 0) {
                    data.write(buffer, 0, count);
                    if (data.size() > MAX_BACKUP_BYTES) {
                        call.reject("too big to be a backup", "NOT_A_BACKUP");
                        return;
                    }
                }
                call.resolve(new JSObject().put("id", uri.toString()).put("data", Base64.encodeToString(data.toByteArray(), Base64.NO_WRAP)));
            } catch (IOException | RuntimeException error) {
                call.reject("the file can't be read", new Exception(error));
            }
        });
    }

    @PluginMethod
    public void deleteBackup(PluginCall call) {
        ownBackup().delete();
        String known = preferences().getString(BACKUP_URI, null);
        if (known != null) {
            Uri uri = Uri.parse(known);
            ContentResolver resolver = getContext().getContentResolver();
            try {
                if (MediaStore.AUTHORITY.equals(uri.getAuthority())) resolver.delete(uri, null, null);
                else DocumentsContract.deleteDocument(resolver, uri);
            } catch (FileNotFoundException | RuntimeException gone) {
                // The user already deleted it, or took back our access to it.
            }
            preferences().edit().remove(BACKUP_URI).apply();
        }
        call.resolve();
    }

    // ---- Saving files to Downloads --------------------------------------------------------------

    @PluginMethod
    public void beginFile(PluginCall call) {
        // The name and type come from whoever sent the file.
        String name = call.getString("name", "").replaceAll("[\\\\/:*?\"<>|\\p{Cntrl}]", "_").replaceAll("^\\.+", "");
        ContentValues values = new ContentValues();
        values.put(MediaStore.MediaColumns.DISPLAY_NAME, name.isEmpty() ? "file" : name);
        values.put(MediaStore.MediaColumns.MIME_TYPE, call.getString("type", "application/octet-stream"));
        values.put(MediaStore.MediaColumns.RELATIVE_PATH, Environment.DIRECTORY_DOWNLOADS + "/pinggg");
        values.put(MediaStore.MediaColumns.IS_PENDING, 1); // hidden from other apps until it's whole
        try {
            ContentResolver resolver = getContext().getContentResolver();
            Uri uri = resolver.insert(MediaStore.Downloads.getContentUri(MediaStore.VOLUME_EXTERNAL_PRIMARY), values);
            saving.put(uri.toString(), resolver.openOutputStream(uri));
            call.resolve(new JSObject().put("id", uri.toString()));
        } catch (IOException | RuntimeException error) {
            call.reject("the file can't be saved", new Exception(error));
        }
    }

    @PluginMethod
    public void appendFile(PluginCall call) {
        OutputStream out = saving.get(call.getString("id", ""));
        if (out == null) {
            call.reject("no such file");
            return;
        }
        try {
            out.write(Base64.decode(call.getString("data", ""), Base64.DEFAULT));
            call.resolve();
        } catch (IOException error) {
            call.reject("the file can't be written", error);
        }
    }

    @PluginMethod
    public void finishFile(PluginCall call) {
        String id = call.getString("id", "");
        OutputStream out = saving.remove(id);
        if (out == null) {
            call.reject("no such file");
            return;
        }
        try {
            out.close();
            ContentValues values = new ContentValues();
            values.put(MediaStore.MediaColumns.IS_PENDING, 0);
            getContext().getContentResolver().update(Uri.parse(id), values, null, null);
        } catch (IOException | RuntimeException error) {
            call.reject("the file can't be saved", new Exception(error));
            return;
        }
        getBridge().executeOnMainThread(() -> Toast.makeText(getContext(), "Saved to Downloads", Toast.LENGTH_SHORT).show());
        open(Uri.parse(id));
        call.resolve();
    }

    @PluginMethod
    public void cancelFile(PluginCall call) {
        String id = call.getString("id", "");
        try (OutputStream out = saving.remove(id)) {
            if (out != null) getContext().getContentResolver().delete(Uri.parse(id), null, null);
        } catch (IOException ignored) {
            // Half a file, already deleted.
        }
        call.resolve();
    }

    /** Opens a file saved earlier. `opened` is false if it's gone. */
    @PluginMethod
    public void openFile(PluginCall call) {
        Uri uri = Uri.parse(call.getString("id", ""));
        boolean exists = false;
        try (InputStream in = getContext().getContentResolver().openInputStream(uri)) {
            exists = in != null;
        } catch (IOException | RuntimeException gone) {
            // Deleted since.
        }
        if (exists) open(uri);
        call.resolve(new JSObject().put("opened", exists));
    }

    /** Shows a file in another app: only kinds that are safe to look at, never an APK or a web page. */
    private void open(Uri uri) {
        String type = getContext().getContentResolver().getType(uri);
        if (type == null || !type.matches("(image/(?!svg).*|video/.*|audio/.*|application/pdf|text/plain)")) return;
        try {
            getActivity().startActivity(new Intent(Intent.ACTION_VIEW).setDataAndType(uri, type).addFlags(Intent.FLAG_GRANT_READ_URI_PERMISSION));
        } catch (ActivityNotFoundException none) {
            // No app for it. It's in Downloads all the same.
        }
    }
}
