import { StatusBar } from 'expo-status-bar';
import { useEffect, useMemo, useState } from 'react';
import { Pressable, ScrollView, StyleSheet, Text, TextInput, View } from 'react-native';

import { AlarmService } from './src/alarm/AlarmService';
import { ArmMode, Sensor, Snapshot } from './src/alarm/types';
import { config } from './src/config';
import { ConnectionStatus, CoreClient } from './src/core/CoreClient';

const STATE_LABEL: Record<Snapshot['state'], string> = {
  disarmed: 'Disarmed',
  leaving: 'Leaving',
  armed: 'Armed',
  countdown: 'Enter PIN',
  triggered: 'ALARM',
};
const COUNTDOWN_CHOICES = [0, 15, 30, 60, 120];

// Skeleton Home screen: live state, countdown, open doors and windows, arm with a chosen
// countdown, disarm with a PIN. The screens in the design doc replace it step by step.
export default function App() {
  const client = useMemo(() => new CoreClient(config.coreUrl, config.coreToken), []);
  const alarm = useMemo(() => new AlarmService(client), [client]);

  const [connection, setConnection] = useState<ConnectionStatus>('disconnected');
  const [snap, setSnap] = useState<Snapshot | null>(null);
  const [sensors, setSensors] = useState<Sensor[]>([]);
  const [countdown, setCountdown] = useState(30);
  const [pin, setPin] = useState('');
  const [error, setError] = useState<string | null>(null);
  const [now, setNow] = useState(Date.now());

  useEffect(() => {
    const offStatus = client.onStatus((s) => {
      setConnection(s);
      if (s === 'connected') {
        alarm
          .load()
          .then((r) => {
            setSnap(r.snapshot);
            setSensors(r.sensors);
            setCountdown(r.defaults.countdownSeconds);
          })
          .catch((e: Error) => setError(e.message));
      }
    });
    const offState = alarm.subscribe(setSnap);
    client.connect();
    const tick = setInterval(() => setNow(Date.now()), 500);
    return () => {
      offStatus();
      offState();
      client.close();
      clearInterval(tick);
    };
  }, [client, alarm]);

  const run = (action: Promise<unknown>) => {
    setError(null);
    action.then(() => setPin('')).catch((e: Error) => setError(e.message));
  };

  const nameOf = (id: string) => sensors.find((s) => s.id === id)?.name ?? id;
  const secondsLeft = snap?.timerEndsAt ? Math.max(0, Math.ceil((snap.timerEndsAt - now) / 1000)) : null;
  const disarmed = !snap || snap.state === 'disarmed';

  return (
    <ScrollView contentContainerStyle={styles.container}>
      <Text style={styles.muted}>Home Guard core: {connection}</Text>
      <Text style={[styles.state, snap?.state === 'triggered' && styles.alarm]}>
        {snap ? STATE_LABEL[snap.state] : '…'}
        {snap?.mode && snap.state !== 'disarmed' ? ` · ${snap.mode}` : ''}
      </Text>
      {secondsLeft !== null && <Text style={styles.timer}>{secondsLeft} s</Text>}
      {snap?.trippedBy && <Text>{nameOf(snap.trippedBy)} opened</Text>}

      <Text style={styles.heading}>Open doors and windows</Text>
      {!snap || snap.openSensors.length === 0 ? (
        <Text style={styles.muted}>All closed</Text>
      ) : (
        snap.openSensors.map((id) => (
          <Text key={id}>
            {nameOf(id)}
            {snap.bypassedSensors.includes(id) ? ' (skipped until it closes)' : ''}
          </Text>
        ))
      )}

      {disarmed ? (
        <>
          <Text style={styles.heading}>Countdown after a door or window opens</Text>
          <View style={styles.row}>
            {COUNTDOWN_CHOICES.map((s) => (
              <Chip key={s} label={s === 0 ? 'Instant' : `${s} s`} selected={countdown === s} onPress={() => setCountdown(s)} />
            ))}
          </View>
          <View style={styles.row}>
            {(['home', 'away', 'night'] as ArmMode[]).map((m) => (
              <Button key={m} label={`Arm ${m}`} onPress={() => run(alarm.arm(m, countdown))} />
            ))}
          </View>
        </>
      ) : (
        <>
          <TextInput
            style={styles.pin}
            value={pin}
            onChangeText={setPin}
            placeholder="PIN"
            keyboardType="number-pad"
            secureTextEntry
          />
          <Button label="Disarm" onPress={() => run(alarm.disarm(pin))} />
        </>
      )}

      {error && <Text style={styles.alarm}>{error}</Text>}
      <StatusBar style="auto" />
    </ScrollView>
  );
}

function Button({ label, onPress }: { label: string; onPress: () => void }) {
  return (
    <Pressable style={styles.button} onPress={onPress}>
      <Text style={styles.buttonText}>{label}</Text>
    </Pressable>
  );
}

function Chip({ label, selected, onPress }: { label: string; selected: boolean; onPress: () => void }) {
  return (
    <Pressable style={[styles.chip, selected && styles.chipOn]} onPress={onPress}>
      <Text style={selected ? styles.buttonText : undefined}>{label}</Text>
    </Pressable>
  );
}

const styles = StyleSheet.create({
  container: { flexGrow: 1, padding: 24, paddingTop: 80, gap: 12 },
  muted: { color: '#666' },
  state: { fontSize: 40, fontWeight: '700' },
  timer: { fontSize: 64, fontWeight: '700', fontVariant: ['tabular-nums'] },
  alarm: { color: '#c00' },
  heading: { marginTop: 16, fontWeight: '600' },
  pin: { borderWidth: 1, borderColor: '#ccc', borderRadius: 8, padding: 12, fontSize: 20, marginTop: 16 },
  row: { flexDirection: 'row', gap: 8, flexWrap: 'wrap' },
  button: { backgroundColor: '#1d4ed8', borderRadius: 8, paddingVertical: 12, paddingHorizontal: 16 },
  buttonText: { color: '#fff', fontWeight: '600' },
  chip: { borderWidth: 1, borderColor: '#1d4ed8', borderRadius: 16, paddingVertical: 6, paddingHorizontal: 12 },
  chipOn: { backgroundColor: '#1d4ed8' },
});
