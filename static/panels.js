      var roomID = window.location.pathname.split("/")[1];
      // This tab must only ever frame the room in the address. A workbook page
      // is an editor: anyone who rewrites its tab list makes it load a new
      // frame, and that frame grabs the keyboard away from the panes beside it.
      // Form data belongs to a sheet; for a workbook, `/=book_formdata/view`
      // is the workbook page of a separate, public room. The server takes
      // `%3D`, and malformed spellings such as `%3%44`, for `=`, while the
      // workbook page cannot read the malformed ones and falls back to its
      // default workbook, so a name that fails to decode leaves every pane
      // empty.
      var roomName = "";
      try { roomName = decodeURIComponent(roomID); } catch (e) {}
      document.getElementById('webappFrame').src = roomName ? "/"+ roomID +"/app" : "about:blank";
      document.getElementById('spreadsheetFrame').src = roomName ? "/"+ roomID +"" : "about:blank";
      document.getElementById('formdataFrame').src = /^[^=]/.test(roomName) ? "/"+ roomID +"_formdata/view" : "about:blank";
