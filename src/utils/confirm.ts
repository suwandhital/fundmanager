import { Alert, Platform } from 'react-native';

/** Asks before something hard to undo. Alert does nothing on web, so the browser dialog is used there. */
export function confirmAction(title: string, message: string, actionLabel: string, onConfirm: () => void): void {
  if (Platform.OS === 'web') {
    if (window.confirm(`${title}\n\n${message}`)) onConfirm();
    return;
  }
  Alert.alert(title, message, [
    { text: 'Cancel', style: 'cancel' },
    { text: actionLabel, style: 'destructive', onPress: onConfirm },
  ]);
}
