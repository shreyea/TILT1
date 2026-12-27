import { registerRootComponent } from 'expo';

// First, so that the background task is known before anything plays.
import './src/services/BackgroundService';
import App from './App';

registerRootComponent(App);
