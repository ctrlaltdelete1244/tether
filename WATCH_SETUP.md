# Put Tether on your Galaxy Watch4 (Windows laptop, nothing to install)

> **Already have Tether on the watch? Upgrade to 1.2.0 (group texts) in 5 steps:**
> 1. Download the new APK (link below) into the same `platform-tools` folder as `adb.exe` (if Windows names it
>    `tether-watch (1).apk`, delete the old one first and rename it to `tether-watch.apk`).
> 2. Watch: **Developer options → Wireless debugging → Pair new device** → `adb pair IP:PAIRPORT` and type the 6-digit code.
> 3. Back on the main **Wireless debugging** screen, note **IP address & port** → `adb connect IP:PORT`.
> 4. Your watch shows up **twice** in `adb devices` (that's normal), so always name it with `-s`:
>    ```
>    adb -s IP:PORT install -r tether-watch.apk
>    ```
>    Wait for **Success**. Your pairing code and settings stay; no need to pair the browser again.
> 5. Open Tether on the watch once so it reconnects, then reload the web page (it updates itself to 0.4.0; if it still
>    says 0.3.x in Settings, reload once more).
>
> **Pictures and group texts need the watch's mobile data (LTE) on** — both are MMS, which goes through the carrier's
> picture server over mobile data, even when the watch is on Wi-Fi.
>
> **What 1.2.0 changes:** a group chat now shows up as **one** conversation (named like "Kyle, Micah +2") with each
> person's name above their messages, instead of one conversation per person. Replying in it sends one group message to
> everyone, and **New** lets you add several people (or type numbers separated by commas) to start a group.

You'll use Google's own **adb** tool straight out of a zip file. Nothing gets installed on the laptop, and you delete the
folder at the end. Takes about 10–15 minutes the first time.

**You need:** your Windows laptop and the watch on the **same Wi-Fi network** (home Wi-Fi works; school, hotel or guest
networks often block this), the watch charged above ~30%, and the Tether watch app file:

**Tether watch APK 1.2.0 — group texts + pictures & GIFs (direct download):** https://drive.usercontent.google.com/download?id=17K0bUoosse3hFelwQOpl8y87K8bFuXvp&export=download&confirm=t
(versionCode 3, SHA-256 `b1c7f799a7723973fc7887b4bdb49de4806af8bb624842fd788e01bc7289d48c`. Older 1.1.0: https://drive.usercontent.google.com/download?id=1WTPfISkjuYRx23GmIrVHYImQQx6mKAX5&export=download&confirm=t)

---

## Part 1 — Get adb on the laptop (no install)

1. Open Google's official page: https://developer.android.com/tools/releases/platform-tools and click
   **Download SDK Platform-Tools for Windows** (accept the terms). The direct file is
   https://dl.google.com/android/repository/platform-tools-latest-windows.zip
2. Open your **Downloads** folder, right-click `platform-tools-latest-windows.zip` → **Extract All…** → **Extract**.
   You now have a folder `platform-tools-latest-windows\platform-tools` with `adb.exe` in it.
3. Download the Tether APK (link above). Move `tether-watch.apk` **into that same `platform-tools` folder** (next to `adb.exe`).
4. Open a terminal in that folder: open the `platform-tools` folder in File Explorer, click the **address bar** at the top,
   type `cmd` and press **Enter**. A black Command Prompt window opens already "inside" the folder.
5. Check it works — type this and press Enter:
   ```
   adb version
   ```
   You should see `Android Debug Bridge version …`. (If Windows Firewall pops up, click **Allow** for private networks.)

> Use **Command Prompt** (cmd) as above. If you end up in PowerShell instead, put `.\` in front: `.\adb version`.

## Part 2 — Turn on debugging on the watch

1. On the watch: **Settings → About watch → Software information**, then tap **Software version** about 5–7 times
   until it says **Developer mode turned on**.
2. Go back to the main Settings list and scroll to the bottom: **Developer options**.
3. Turn on **ADB debugging** (confirm **OK**).
4. Make sure the watch is on Wi-Fi: **Settings → Connections → Wi-Fi** → connected to the same network as the laptop.
   Tip: temporarily turn **Bluetooth off** on the watch (Settings → Connections → Bluetooth) so it really stays on Wi-Fi.
5. Back in **Developer options**, look for one of these (which one you see depends on your watch's software version):
   * **Debug over Wi-Fi** → turn it on. It shows an address like `192.168.1.23:5555`. → follow **Path A**.
   * **Wireless debugging** → turn it on. → follow **Path B**.

Keep the watch screen on during the next part (tap it now and then). The watch drops Wi-Fi when the screen sleeps.

## Part 3 — Connect the laptop to the watch

### Path A — "Debug over Wi-Fi" (shows an address ending in :5555)
1. In the Command Prompt, type (use the address your watch shows):
   ```
   adb connect 192.168.1.23:5555
   ```
2. The watch asks **Allow debugging?** → check **Always allow from this computer** → tap **OK**.
3. Type `adb devices`. You should see your address followed by **device**. If it says **unauthorized**, look at the watch
   for the prompt and run `adb connect …` again.

### Path B — "Wireless debugging" (pairing code)
1. On the watch, inside **Wireless debugging**, tap **Pair new device**. It shows a **6-digit code** and an address
   like `192.168.1.23:37159`.
2. In the Command Prompt (use the address and code from the watch):
   ```
   adb pair 192.168.1.23:37159
   ```
   When it asks `Enter pairing code:`, type the 6 digits and press Enter → `Successfully paired`.
3. Go back one screen on the watch (the main **Wireless debugging** screen). It shows **IP address & port**, e.g.
   `192.168.1.23:41235` — **this port is different from the pairing port**. Then:
   ```
   adb connect 192.168.1.23:41235
   ```
4. `adb devices` should list it as **device**.

## Part 4 — Install Tether

```
adb install -r tether-watch.apk
```
Wait for **Success** (10–30 seconds over Wi-Fi). `-r` means "replace", so the same command installs updates later.

## Part 5 — First launch and permissions

1. On the watch, open the app list and tap **Tether**.
2. It asks for permissions — tap **Allow** for each: **SMS** (send and view texts), **Contacts**, **Phone**, **Notifications**.
3. Turn Tether **ON**. Wait for the status dot to turn teal (**Online**). The first connection can take up to a minute while the relay wakes up.
4. On your laptop or phone, open https://ctrlaltdelete1244.github.io/tether/ , type the **pairing code** shown on the watch, tap **Pair**.
5. Test: send a short text to your own number or a family member and watch for the ✓ ticks.

**If the permission prompts didn't show up** (or you tapped Deny), you can grant them from the laptop while still connected:
```
adb shell pm grant com.greywolf.tether android.permission.SEND_SMS
adb shell pm grant com.greywolf.tether android.permission.RECEIVE_SMS
adb shell pm grant com.greywolf.tether android.permission.READ_SMS
adb shell pm grant com.greywolf.tether android.permission.READ_CONTACTS
adb shell pm grant com.greywolf.tether android.permission.READ_PHONE_STATE
adb shell pm grant com.greywolf.tether android.permission.READ_PHONE_NUMBERS
adb shell pm grant com.greywolf.tether android.permission.POST_NOTIFICATIONS
```
(The last two may print an error on older watch software — that's fine.)

**Optional — keep it connected with the screen off** (recommended for "Always" mode; stops battery saving from pausing Tether):
```
adb shell dumpsys deviceidle whitelist +com.greywolf.tether
```

## Part 6 — Clean up

1. In the Command Prompt:
   ```
   adb disconnect
   adb kill-server
   ```
   then close the window.
2. Delete the `platform-tools-latest-windows` folder and the `.zip` from Downloads (keep `tether-watch.apk` somewhere if you like).
3. On the watch: **Settings → Developer options** → turn off **Debug over Wi-Fi / Wireless debugging** and **ADB debugging**.
   (You can leave Developer options visible; it's harmless. Turn Bluetooth back on.)

To update Tether later: repeat Parts 1–4 with the new APK (same `adb install -r` command). Your pairing code and settings stay.

---

## Troubleshooting

| What you see | What to do |
|---|---|
| `'adb' is not recognized…` | The terminal isn't in the platform-tools folder, or you're in PowerShell. Redo Part 1 step 4, or type `.\adb …`. |
| `cannot connect to …: No connection could be made… (10061)` / **connection refused** | Debugging isn't on, or the port is wrong. Re-check the address on the watch (Path B: use the **IP address & port** from the main Wireless debugging screen for `connect`, and the **Pair new device** one only for `pair`). Make sure both are on the same Wi-Fi and the watch screen is on. Toggle Wireless debugging / Debug over Wi-Fi off and on — the port changes each time. |
| `failed to connect` / it hangs / `timed out` | The watch's Wi-Fi went to sleep. Wake the screen, turn watch Bluetooth off, or put the watch on its charger (with **Developer options → Stay awake while charging** on, if offered). Guest/school networks often block device-to-device traffic: use home Wi-Fi or a phone hotspot that both join. |
| `unauthorized` in `adb devices` | Look at the watch for **Allow debugging?** and tap OK (with "Always allow"). If no prompt: `adb kill-server`, then `adb connect …` again. Still stuck: Developer options → **Revoke authorizations** (if present), then reconnect. |
| `offline` in `adb devices` | `adb disconnect`, then `adb connect …` again. |
| Pairing code rejected / `failed: Wrong password or connection was dropped` | Codes expire quickly. Tap **Pair new device** again and use the new code and new port right away. |
| `more than one device/emulator` | Another phone is plugged in or connected. Add `-s` and the watch address: `adb -s 192.168.1.23:41235 install -r tether-watch.apk`. |
| `INSTALL_FAILED_UPDATE_INCOMPATIBLE` | An older copy signed differently is on the watch. `adb uninstall com.greywolf.tether`, then install again (you'll get a new pairing code). |
| Tether shows **Texts can't be sent** | Samsung or the carrier refused the send. Try one text from Samsung Messages on the watch to confirm the watch number can text at all. If Samsung Messages works but Tether is blocked, tell Hark the exact message the watch shows. |
| A picture says **Picture messages need the watch's mobile data** | Turn on Mobile data/LTE on the watch (Settings → Connections → Mobile networks). MMS can't go over Wi-Fi. |
| A picture fails with **isn't set up for picture messages** / **MMS settings/APN** | The watch's Tello APN may lack MMS settings. Send one picture from Messages on the watch to check MMS works there at all; tell Hark what happens. |
| A picture shows **Sent** but isn't in Messages on the watch | Android only files sent picture messages for some apps; the person still gets it. Ask them to confirm. |
| Pictures you **receive** don't show up in Tether | Open Messages on the watch: it has to download the picture first (Tether reads what Messages saved). |
| Laptop says **Waiting for your watch** for a long time | Open Tether on the watch: it reconnects right away. In "Only while a device is open" mode the watch checks every 2 minutes. |
