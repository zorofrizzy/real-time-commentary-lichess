# Demo
- URL: https://www.loom.com/share/25bd94d355ba4f3b8308899201d3d58e

# What is it?
- A real-time chess commentary creator.
- Performs commentary on Lichess.org matches.

# How to use it?
- Add as a simple plugin to chrome.
  1. Download git repo.
  2. Open chrome, manage extensions
  3. Turn on developer mode.
  4. Load Unpacked
  5. Select path to Lichess-Json-extension/
 
- Run Backend
  1. Update .env based on .env-sample
  2. Open Cmd
    ```
    pip install -r requirements.txt
    cd backend
    uvicorn main:app --reload
    ```
# Tech stack?
- Javascript
- Python
- FastAPI
- Gemini
- Elevenlabs
- Websockets
       
