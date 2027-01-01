/** For a user that is not needed any more. `install.sh` and `docs/` have the same, which a test compares. */
export const turnOffOptions = '--lock --expiredate 1 --shell /usr/sbin/nologin';
export const turnOffCommand = (username: string) => `sudo usermod ${turnOffOptions} ${username}`;
export const turnOnCommand = (username: string) =>
  `sudo usermod --unlock --expiredate '' --shell /bin/bash ${username}`;
/** Ends the user's sessions and own services, which go on after `turnOffCommand`. */
export const stopProgramsCommand = (username: string) =>
  `sudo loginctl disable-linger ${username}; sudo loginctl terminate-user ${username}`;
/** Lets the user's own services run without a login, as before `stopProgramsCommand`. */
export const turnLingeringOnCommand = (username: string) => `sudo loginctl enable-linger ${username}`;
